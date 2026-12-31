import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JobManager } from "../src/manager.ts";
import { offer } from "@nothankyouzzz/pi-kit/extension";
import { commandContext, createHarness, tempDir, waitUntil } from "./helpers.ts";

function setup(t: TestContext) {
	const manager = new JobManager({ output: { maxLines: 2 } });
	t.after(() => manager.reset("shutdown"));
	const events: string[] = [];
	return { manager, events, dir: tempDir(t), deliver: (event: string) => events.push(event) };
}

test("a literal across chunks fires once, even when its line is evicted from the log", async t => {
	const { manager, events, dir, deliver } = setup(t);
	const { id } = manager.start("printf '\\033[32mREA'; sleep 0.1; printf 'DY\\033[0m\\nREADY\\na\\nb\\n'", dir);
	manager.watch(id, { match: "READY" }, deliver);
	assert.throws(() => manager.watch(id, "exit", deliver), /Already watching/);
	assert.ok(await manager.waitForSettle(id, 3000));
	assert.deepEqual(manager.read(id)?.lines, ["a", "b"]);
	assert.deepEqual(events, ["matched"]);
	assert.deepEqual(manager.watches(), []);
});

test("exit and failure watches diverge, and stopped or reset jobs cannot fire", async t => {
	const { manager, events, dir, deliver } = setup(t);
	for (const [command, trigger] of [["true", "failure"], ["true", "exit"], ["exit 2", "failure"]] as const) {
		const { id } = manager.start(command, dir);
		manager.watch(id, trigger, deliver);
		await manager.waitForSettle(id, 3000);
	}
	const { id } = manager.start("sleep 10", dir);
	manager.watch(id, "exit", deliver);
	await manager.stop(id);
	const next = manager.start("sleep 10", dir);
	manager.watch(next.id, { match: "late" }, deliver);
	manager.reset("tree");
	assert.equal(manager.get(next.id), undefined);
	assert.deepEqual(manager.watches(), []);
	assert.deepEqual(events, ["done", "failed"]);
});

test("a retained match need not wait for a newline, and unsubscribe leaves the job alone", async t => {
	const { manager, events, dir, deliver } = setup(t);
	const { id } = manager.start("printf 'READY'; sleep 10", dir);
	await waitUntil(() => manager.read(id)?.lines[0] === "READY", "ready output");
	manager.watch(id, { match: "READY" }, deliver);
	manager.watch(id, "exit", deliver);
	assert.ok(manager.unwatch(id));
	assert.equal(manager.get(id)?.status, "running");
	await manager.stop(id);
	assert.deepEqual(events, ["matched"]);
});

test("only explicit, confirmed, idle watches wake once, never with command, match text or logs", async t => {
	const h = createHarness(t);
	const c = h.context(tempDir(t));
	const hits: string[] = [];
	offer(h.pi, "pi.jobs.watch.v1", event => { hits.push(event); });
	let idle = true;
	const ctx = commandContext(c.ctx, { isIdle: () => idle, hasPendingMessages: () => false,
		ui: { ...c.ctx.ui, getEditorText: () => "" } });
	const run = (args: string) => h.command("jobs").handler(args, ctx);
	async function start() {
		const result = await h.tool("job_start").execute("start", { command: "sleep 0.2; printf 'PRIVATE\\nPRIVATE\\n'" }, undefined, undefined, c.ctx);
		return result.details.job.id as string;
	}
	const id = await start();
	await run("watch --wake " + id + " match PRIVATE");
	assert.match(c.confirms.at(-1)!.message, /one billable/);
	await waitUntil(() => h.messages.length === 1, "one wake");
	assert.doesNotMatch(JSON.stringify([h.activity, h.messages]), /PRIVATE|printf/);
	idle = false;
	const second = await start();
	await run("watch --wake " + second);
	await waitUntil(() => c.notices.some(n => n.text.includes("No model wake")), "local fallback");
	assert.equal(h.messages.length, 1);
	const third = await start();
	await run("watch " + third);
	await run("unwatch " + third);
	c.setConfirm(() => false);
	await run("watch --wake " + third);
	await waitUntil(() => h.activity.some(e => e.id === third && e.state === "done"), "done");
	assert.equal(h.messages.length, 1);
	assert.ok(!c.notices.some(n => n.text.startsWith("Job " + third + ":")));
	assert.deepEqual(hits, ["matched", "done"], "one private signal per hit, whether the approved wake runs or falls back");
});

test("a failing desktop listener cannot invalidate an already delivered watch", async t => {
	const h = createHarness(t);
	const c = h.context(tempDir(t));
	let calls = 0;
	offer(h.pi, "pi.jobs.watch.v1", () => { calls++; throw new Error("offline"); });
	const start = await h.tool("job_start").execute("start", { command: "exit 2" }, undefined, undefined, c.ctx);
	const { id } = start.details.job;
	await h.command("jobs").handler("watch " + id, commandContext(c.ctx));
	await waitUntil(() => h.activity.some(e => e.id === id && e.state === "failed"), "failed");
	assert.equal(calls, 1);
	assert.ok(h.activity.find(e => e.id === id && e.state === "failed")?.notified);
	assert.equal(c.notices.filter(n => n.text.startsWith("Job " + id + ":")).length, 1);
});

test("a branch switch while waiting for consent cancels the subscription", async t => {
	const h = createHarness(t);
	const c = h.context(tempDir(t));
	const start = await h.tool("job_start").execute("start", { command: "sleep 10" }, undefined, undefined, c.ctx);
	c.setConfirm(() => { h.emit("session_tree", {}, c.ctx); return true; });
	await h.command("jobs").handler("watch --wake " + start.details.job.id, commandContext(c.ctx));
	assert.deepEqual(h.messages, []);
	assert.equal(h.activity.at(-1)?.state, "removed");
	assert.ok(!c.notices.some(n => n.text.includes("Watching")));
});
