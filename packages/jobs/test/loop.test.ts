import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseLoop } from "../src/loop.ts";
import { commandContext, createHarness, tempDir, waitUntil } from "./helpers.ts";

test("loop accepts only finite budgets with room for a final start", () => {
	assert.deepEqual(parseLoop("every 1m 2 printf hi"), { delay: 60000, total: 2, command: "printf hi" });
	for (const attempt of ["every 0s 1 x", "every 4s 2 x", "every 1m 21 x", "every 1h 2 x", "every 20m 0 x", "every 1m 2"]) {
		assert.equal(parseLoop(attempt), undefined);
	}
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

function fixture(t: TestContext) {
	const h = createHarness(t);
	const cwd = tempDir(t);
	const tui = h.context(cwd);
	const ctx = commandContext(tui.ctx);
	const loop = (args: string) => h.command("loop").handler(args, ctx);
	t.after(() => { h.emit("session_shutdown", {}, ctx); });
	return { ...h, ...tui, ctx, cwd, loop };
}

test("a real job runs only after consent; the remaining batch can be cancelled", async t => {
	const h = fixture(t);
	const command = "every 5s 2 printf ok >> check.txt";
	h.setConfirm(() => false);
	await h.loop(command);
	assert.equal(h.activity.length, 0);
	assert.ok(h.confirms[0].message.includes(h.cwd));
	assert.match(h.confirms[0].message, /printf ok >> check.txt[\s\S]*At most 2 runs/);
	h.setConfirm(() => true);
	await h.loop(command);
	await waitUntil(() => h.activity.some(a => a.source === "loop" && a.detail?.includes("next ")), "first job exit");
	await h.loop("status");
	assert.match(h.notices.at(-1)!.text, /1\/2 started · next/);
	await h.loop("cancel");
	assert.match(h.notices.at(-1)!.text, /No further runs/);
	assert.equal(readFileSync(join(h.cwd, "check.txt"), "utf8"), "ok");
});

test("cancel, branch reset and policy changes invalidate pending confirmations", async t => {
	const h = fixture(t);
	let rule = "allow";
	const emit = h.pi.events.emit;
	t.mock.method(h.pi.events, "emit", (channel: string, value: unknown) => {
		if (channel === "pi.job-permission.v1") (value as (check: () => unknown) => void)(() => ({ decision: rule, reason: "matched permission" }));
		else emit(channel, value);
	});
	const command = "every 5s 2 echo never";
	for (const change of ["cancel", "session_tree", "deny"]) {
		const gate = deferred<boolean>();
		h.setConfirm(() => gate.promise);
		const pending = h.loop(command);
		if (change === "cancel") await h.loop("cancel");
		else if (change === "deny") rule = change;
		else h.emit(change, {}, h.ctx);
		gate.resolve(true);
		await pending;
	}
	rule = "ask";
	await h.loop(command);
	assert.equal(h.confirms.length, 3);
	assert.ok(h.notices.at(-1)!.text.includes("matched permission"));
	assert.ok(!h.activity.some(a => a.source === "jobs"));
});

test("no catch-up or overlap: a timer is armed only after exit and rechecks every start", async t => {
	const h = fixture(t);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { JobManager } = await import("../src/manager.ts");
	let runs = 0;
	const result = deferred<{ status: "done"; exitCode: number }>();
	t.mock.method(JobManager.prototype, "start", () => ({ id: "fake" + ++runs }));
	t.mock.method(JobManager.prototype, "completion", () => result.promise);
	await h.loop("every 5s 3 echo fake");
	t.mock.timers.tick(15000);
	assert.equal(runs, 1);
	result.resolve({ status: "done", exitCode: 0 });
	await Promise.resolve();
	t.mock.timers.tick(4999);
	assert.equal(runs, 1);
	t.mock.timers.tick(1);
	assert.equal(runs, 2);
	await Promise.resolve();
	await h.loop("cancel");
	t.mock.timers.tick(60000);
	assert.equal(runs, 2);
	await h.loop("every 5s 3 echo fake");
	await Promise.resolve();
	h.ctx.isProjectTrusted = () => false;
	t.mock.timers.tick(5000);
	assert.equal(runs, 3);
	assert.match(h.notices.at(-1)!.text, /trusted TUI/);
});

test("failed commands stop the batch with an activity reason", async t => {
	const h = fixture(t);
	await h.loop("every 5s 2 exit 3");
	await waitUntil(() => h.activity.some(a => a.source === "loop" && a.state === "failed"), "failure");
	assert.match(h.notices.at(-1)!.text, /Loop stopped at .*failed/);
	await h.loop("status");
	assert.match(h.notices.at(-1)!.text, /No active loop/);
});
