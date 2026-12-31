import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import permissions from "../../permissions/src/index.ts";
import { commandContext, createHarness, tempDir } from "./helpers.ts";

// Pi's tool_call preflight is separate from the tool's execute method.
// Exercise the real permission rule handler, not a second policy in Jobs.
function fixture(t: TestContext) {
	const h = createHarness(t);
	const ui = h.context(tempDir(t));
	const { ctx } = ui;
	const gates = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	permissions({ ...h.pi, on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
		gates.set(name, handler);
	} } as unknown as ExtensionAPI);
	const event = (type: string, extra = {}) => gates.get(type)?.({ type, ...extra }, ctx);
	event("session_start");
	t.after(() => {
		event("session_shutdown");
		h.emit("session_shutdown", {}, ctx);
	});
	const rule = (args: string) => h.command("permissions").handler(args, commandContext(ctx));
	async function call(toolName: string, input: Record<string, string | number | boolean>) {
		const decision = await event("tool_call", { toolName, input, toolCallId: "test" }) as { block?: boolean } | undefined;
		if (decision?.block) return undefined;
		return (await h.tool(toolName).execute("test", input, undefined, undefined, ctx)).details;
	}
	return { ...ui, rule, call, activity: h.activity, event };
}

test("unmatched and allowed jobs do not ask or remember command-specific grants", async t => {
	const h = fixture(t);
	for (const [rule, command] of [["", "printf one"], ["add allow job_start", "printf two"]]) {
		if (rule) await h.rule(rule);
		const result = await h.call("job_start", { command });
		assert.equal(result?.started, true);
		assert.equal(result.job.command, command);
		assert.equal(result.job.cwd, h.ctx.cwd);
		const read = await h.call("job_status", { id: result.job.id, wait: true });
		assert.equal(read.job.status, "done");
		assert.equal(read.job.exitCode, 0);
	}
	assert.equal(h.confirms.length, 0);
});

test("ask is per call, deny blocks, and Jobs never prompts a second time", async t => {
	const h = fixture(t);
	const input = { command: "sleep 30" };
	await h.rule("add deny job_start");
	assert.equal(await h.call("job_start", input), undefined);
	assert.equal(h.confirms.length, 0);
	await h.rule("add ask job_start");
	h.setConfirm(() => false);
	assert.equal(await h.call("job_start", input), undefined);
	assert.equal(h.activity.length, 0);
	h.setConfirm(() => true);
	const start = await h.call("job_start", input);
	assert.equal(start?.started, true);
	assert.equal(h.confirms.length, 2);
	assert.ok(h.confirms[1].message.includes(input.command));
	assert.ok(h.confirms[1].message.includes(h.ctx.cwd));
	const job = { id: start.job.id };
	await h.rule("add deny job_stop");
	assert.equal(await h.call("job_stop", job), undefined);
	assert.equal((await h.call("job_status", job)).job.status, "running");
	await h.rule("add ask job_stop");
	const stop = await h.call("job_stop", job);
	assert.equal(stop?.stopped, true);
	assert.equal(h.confirms.length, 3);
	assert.ok(h.confirms[2].message.includes(job.id));
});

test("a stale Permissions dialog cannot start a job after changing branches", async t => {
	const h = fixture(t);
	await h.rule("add ask job_start");
	h.setConfirm(() => { h.event("session_tree"); return true; });
	assert.equal(await h.call("job_start", { command: "printf never" }), undefined);
	assert.equal(h.activity.length, 0);
});
