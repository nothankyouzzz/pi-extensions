import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import workspace from "../src/index.ts";
import diff from "../../diff/src/index.ts";
import rewind from "../../rewind/src/index.ts";
import permissions from "../../permissions/src/index.ts";
import tasks from "../../tasks/src/index.ts";
import plan from "../../plan/src/index.ts";

test("real Pi: script projections are structured, captured and subject to the same permissions", async t => {
	const h = await agent(t, [permissions, workspace, rewind, diff, tasks, plan]);
	await h.session.prompt("direct");
	assert.ok(h.declared().includes("workspace__edit"));
	h.codemode();
	await h.command("rewind", "on");
	const edit = `
		const {files:[file]} = await tools.workspace.read({paths:["source.txt"]})
		const patch = {path:file.path, version:file.version, edits:[{oldText:"first", newText:"edited"}]}
		const preview = await tools.workspace.edit({files:[patch], dryRun:true})
		const result = await tools.workspace.edit({files:[patch]})
		return [preview.applied,result.applied,result.files[0].changed].join(":")
	`;
	const call = await h.script(edit);
	assert.match(call.text, /false:true:true/);
	assert.ok(!h.declared().includes("workspace__edit"));
	assert.ok(h.declared().includes("task_write"));
	const path = join(h.cwd, "source.txt");
	assert.equal(readFileSync(path, "utf8"), "edited\n");
	assert.match((await h.call("change_summary", { scope: "request", path: "source.txt" })).text, /workspace__edit[\s\S]*edited/);
	writeFileSync(path, "first\n");
	assert.match((await h.call("change_summary", { scope: "session" })).text, /no longer current/);
	await h.command("permissions", "add deny edit");
	assert.match((await h.script(edit)).text, /Blocked by permissions/);
	assert.equal(readFileSync(path, "utf8"), "first\n");
	const report = await h.script('return (await tools.task_write({ add:[{name:"Build"}] })).tasks[0].name');
	assert.match(report.text, /Build/);
	await h.command("plan", "on");
	await h.session.prompt("plan");
	assert.ok(!h.declared().includes("codemode"));
	assert.ok(!h.declared().includes("workspace__edit"));
});

test("request scope separates user prompts and does not attribute outside edits", async t => {
	const h = await agent(t, [workspace, diff, rewind]);
	await h.command("rewind", "on");
	const edit = (oldText: string, newText: string) => h.call("edit", { path: "source.txt", edits: [{ oldText, newText }] });
	assert.equal((await edit("first", "second")).error, false);
	assert.equal((await edit("second", "third")).error, false);
	const last = await h.call("change_summary", { scope: "request", path: "source.txt" });
	assert.match(last.text, /third/);
	assert.doesNotMatch(last.text, /first/);
	const session = await h.call("change_summary", { scope: "session", path: "source.txt" });
	assert.match(session.text, /first/);
	writeFileSync(join(h.cwd, "source.txt"), "not captured");
	const changed = await h.call("change_summary", { scope: "request", path: "source.txt" });
	assert.match(changed.text, /no longer current/);
	assert.doesNotMatch(changed.text, /not captured/);
	await h.command("rewind", "off");
	assert.equal((await h.call("change_summary", { scope: "session" })).error, true);
});

test("removing read from the loadout prevents a batch read", async t => {
	const h = await agent(t, [workspace]);
	h.codemode();
	h.session.setActiveToolsByName(h.session.getActiveToolNames().filter(n => n !== "read"));
	assert.match((await h.script('return await tools.workspace.read({paths:["source.txt"]})')).text, /disabled/);
});
