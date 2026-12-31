import assert from "node:assert/strict";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import activity from "../../activity/src/index.ts";
import tasks from "../../tasks/src/index.ts";
import workspace from "../../workspace-tools/src/index.ts";
import history from "../src/index.ts";
import { recap } from "../src/recap.ts";

for (const [order, extensions] of [
	["History first", [history, tasks, activity]],
	["History last", [activity, tasks, history]],
	["without Activity", [tasks, history]],
] as const) {
	test(`recap follows pending tasks across tree navigation (${order})`, async t => {
		const h = await agent(t, [...extensions]);
		const root = h.sm.appendCustomEntry("root", {});
		await h.call("task_write", { add: [{ name: "unpublished title" }] });
		const leaf = h.sm.getLeafId()!;
		const runner = h.session.extensionRunner;
		const command = runner.getCommand("recap")!;
		const summary = async () => {
			// Request the text version of the same snapshot used by the overlay.
			await command.handler("", { ...runner.createCommandContext(), mode: "rpc" });
			return h.notices.at(-1)!;
		};
		assert.match(await summary(), /1 open decision/);
		await h.session.navigateTree(root);
		assert.doesNotMatch(await summary(), /open decision/);
		await h.session.navigateTree(leaf);
		const restored = await summary();
		assert.match(restored, /1 open decision/);
		assert.doesNotMatch(restored, /unpublished title/);
		assert.deepEqual(h.errors, []);
	});
}

test("recap counts applied workspace edits and nested writes, not previews or tool payloads", async t => {
	const h = await agent(t, [workspace]);
	const path = "source.txt";
	const read = await h.call("workspace__read", { paths: [path] });
	const { files: [{ version }] } = read.data as { files: { version: string }[] };
	const files = [{ path, version, edits: [{ oldText: "first", newText: "second" }] }];
	const count = () => recap(h.sm.getBranch()).edits;
	assert.equal((await h.call("workspace__edit", { files, dryRun: true })).error, false);
	assert.equal(count(), 0);
	assert.equal((await h.call("workspace__edit", { files })).error, false);
	assert.equal(count(), 1);
	h.codemode();
	const call = await h.script(`
		const {files:[file]} = await tools.workspace.read({paths:["source.txt"]});
		const files = [{path:file.path, version:file.version, edits:[{oldText:"second", newText:"third"}]}];
		await tools.workspace.edit({files, dryRun:true});
		await tools.workspace.edit({files});
		await tools.edit({path:file.path, edits:[{oldText:"third", newText:"fourth"}]});
	`);
	assert.equal(call.error, false, call.text);
	assert.equal(count(), 2);
});
