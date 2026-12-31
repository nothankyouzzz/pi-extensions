import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JobManager, type JobEvent, type JobSummary } from "../src/manager.ts";
import { processAlive, sleep, tempDir, waitUntil } from "./helpers.ts";

async function settled(manager: JobManager, id: string, timeoutMs = 5_000): Promise<JobSummary> {
	await waitUntil(() => manager.get(id)?.status !== "running", `job ${id} to settle`, timeoutMs);
	return manager.get(id)!;
}

function setup(t: TestContext, options: ConstructorParameters<typeof JobManager>[0] = {}) {
	const events: JobEvent[] = [];
	const manager = new JobManager({ ...options, onEvent: event => events.push(event) });
	t.after(() => manager.reset("shutdown"));
	return { manager, events, dir: tempDir(t) };
}

test("runs a command, captures sanitized stdout and stderr, and emits bounded lifecycle events", async t => {
	const { manager, events, dir } = setup(t);
	const command = "printf '\\033[31mred\\033[0m\\nsecond\\n'";
	const started = manager.start(command, dir);
	assert.match(started.id, /^j\d+$/);
	assert.equal(started.status, "running");
	assert.equal(started.cwd, dir);
	assert.equal(started.command, command);
	assert.ok(started.pid && started.pid > 0);

	const final = await settled(manager, started.id);
	assert.equal(final.status, "done");
	assert.equal(final.exitCode, 0);
	assert.equal(final.signal, null);
	assert.ok(final.durationMs >= 0);
	const read = manager.read(started.id)!;
	assert.equal(read.job.id, started.id);
	assert.deepEqual(read.lines, ["red", "second"]);
	assert.equal(read.truncated, false);
	assert.equal(read.omittedLines, 0);
	assert.deepEqual(events.map(event => [event.kind, event.job.status]), [
		["started", "running"],
		["settled", "done"],
	]);
	for (const event of events) {
		assert.equal("output" in event, false);
		assert.equal("logs" in event, false);
	}
	assert.equal(manager.runningCount(), 0);
	assert.equal(manager.hasRunning(), false);
});

test("a completion snapshot survives eviction, with a byte-bounded UTF-8 tail", async t => {
	const { manager, dir } = setup(t, { maxJobs: 1, maxRunning: 1 });
	const receipts: import("../src/manager.ts").JobCompletion[] = [];
	const job = manager.launch("node -e \"console.log('文'.repeat(1800));process.exitCode=9\"", dir, {
		onComplete: receipt => receipts.push(receipt),
	});
	await settled(manager, job.id);
	manager.start("true", dir);
	assert.equal(manager.get(job.id), undefined);
	assert.equal(receipts.length, 1);
	assert.equal(receipts[0].job.exitCode, 9);
	assert.equal(receipts[0].truncated, true);
	assert.equal(receipts[0].lines[0], "文".repeat(1000));
});

test("nonzero exit is failed and missing directory is rejected before spawning", async t => {
	const { manager, dir } = setup(t);
	const started = manager.start("printf 'oops\\n'; exit 3", dir);
	const final = await settled(manager, started.id);
	assert.equal(final.status, "failed");
	assert.equal(final.exitCode, 3);
	assert.deepEqual(manager.read(started.id)!.lines, ["oops"]);
	assert.throws(() => manager.start("printf hi", dir + "/missing"), /Working directory does not exist/);
	assert.throws(() => manager.start("   ", dir), /Enter a command/);
	assert.throws(() => manager.start("x".repeat(4_097), dir), /too long/);
	assert.equal(manager.list().length, 1);
});

test("stop kills the whole Linux process group including a background child", { skip: process.platform === "win32" }, async t => {
	const { manager, dir } = setup(t);
	const job = manager.start("sleep 30 & echo $!; wait", dir);
	let childPid = 0;
	await waitUntil(() => {
		const lines = manager.read(job.id)?.lines ?? [];
		childPid = Number(lines.find(line => /^\d+$/.test(line)) ?? 0);
		return childPid > 0;
	}, "child pid line");
	assert.ok(processAlive(childPid));
	await manager.stop(job.id, "user");
	const final = manager.get(job.id)!;
	assert.equal(final.status, "stopped");
	assert.equal(final.stopReason, "user");
	await waitUntil(() => !processAlive(childPid), "background child to exit");
	await waitUntil(() => !processAlive(job.pid!), "shell to exit");
});

test("a process that ignores SIGTERM is killed after the grace period", async t => {
	const { manager, dir } = setup(t, { killGraceMs: 100 });
	const job = manager.start("trap '' TERM; while :; do sleep 0.2; done", dir);
	await sleep(80);
	assert.equal(manager.get(job.id)?.status, "running");
	const begun = Date.now();
	await manager.stop(job.id, "user");
	const final = manager.get(job.id)!;
	assert.equal(final.status, "stopped");
	assert.ok(Date.now() - begun >= 80, "gave the process a chance to exit gracefully");
	await waitUntil(() => !processAlive(job.pid!), "SIGKILLed process to exit");
});

test("max runtime stops a long job and reports timed_out", async t => {
	const { manager, dir } = setup(t, { maxRuntimeMs: 120, killGraceMs: 50 });
	const job = manager.start("sleep 30", dir);
	await waitUntil(() => manager.get(job.id)?.status !== "running", "runtime timeout", 4_000);
	const final = manager.get(job.id)!;
	assert.equal(final.status, "timed_out");
	assert.equal(final.stopReason, "timeout");
	await waitUntil(() => !processAlive(job.pid!), "timed out process to exit");
	assert.equal(await manager.waitForSettle(job.id, 10), true);
});

test("a shell that exits leaves no background child behind", { skip: process.platform === "win32" }, async t => {
	const { manager, dir } = setup(t);
	const job = manager.start("sleep 30 & echo $!; exit 0", dir);
	const final = await settled(manager, job.id);
	assert.equal(final.status, "done");
	const line = manager.read(job.id)!.lines.find(value => /^\d+$/.test(value));
	assert.ok(line, "printed child pid");
	const childPid = Number(line);
	await waitUntil(() => !processAlive(childPid), "orphan child to be reaped");
});

test("output, line count and retained jobs stay bounded", async t => {
	const { manager, events, dir } = setup(t, {
		output: { maxBytes: 700, maxLines: 40, maxLineLength: 120 },
		maxRunning: 1,
		maxJobs: 2,
	});
	const noisy = "node -e \"for (let i = 0; i < 300; i++) console.log('line ' + i + ' ' + 'x'.repeat(60))\"";
	const job = manager.start(noisy, dir);
	const final = await settled(manager, job.id);
	assert.equal(final.status, "done");
	const all = manager.read(job.id)!;
	assert.ok(all.lines.length <= 40);
	assert.ok(all.omittedLines > 200);
	assert.equal(all.truncated, true);
	assert.ok(Buffer.byteLength(all.lines.join("\n"), "utf8") <= 700);
	const tail = manager.read(job.id, { maxLines: 3 })!;
	assert.equal(tail.lines.length, 3);
	assert.ok(tail.omittedLines > all.omittedLines);
	assert.equal(tail.lines.at(-1), `line 299 ${"x".repeat(60)}`);

	const long = manager.start("node -e \"process.stdout.write('a'.repeat(800))\"", dir);
	await settled(manager, long.id);
	const longRead = manager.read(long.id)!;
	assert.equal(longRead.lines[0], "a".repeat(120) + "…");
	assert.equal(longRead.truncated, true);

	await waitUntil(() => manager.runningCount() === 0);
	// A single running job fills maxRunning; a second is refused.
	const running = manager.start("sleep 30", dir);
	assert.throws(() => manager.start("sleep 30", dir), /Too many running jobs/);
	await manager.stop(running.id, "user");

	// maxJobs keeps the two newest entries and emits removed for evicted ones.
	await manager.stop(job.id, "user");
	await manager.stop(long.id, "user");
	const one = manager.start("true", dir); await settled(manager, one.id);
	const two = manager.start("true", dir); await settled(manager, two.id);
	assert.equal(manager.list().length, 2);
	const three = manager.start("true", dir);
	await settled(manager, three.id);
	assert.equal(manager.list().length, 2);
	assert.equal(manager.get(one.id), undefined);
	assert.ok(events.some(event => event.kind === "removed" && event.id === one.id && event.reason === "evicted"));
});

test("reset clears running and finished jobs, kills process groups and emits removals", { skip: process.platform === "win32" }, async t => {
	const { manager, events, dir } = setup(t);
	const running = manager.start("sleep 30 & echo $!; wait", dir);
	let childPid = 0;
	await waitUntil(() => {
		childPid = Number(manager.read(running.id)?.lines.find(line => /^\d+$/.test(line)) ?? 0);
		return childPid > 0;
	}, "child pid");
	const finished = manager.start("true", dir);
	await settled(manager, finished.id);
	const revision = manager.revision;
	manager.reset("shutdown");
	const afterReset = manager.revision;
	assert.ok(afterReset > revision);
	assert.deepEqual(manager.list(), []);
	await waitUntil(() => !processAlive(running.pid!) && !processAlive(childPid), "running tree killed");
	// Late close/finalize for a removed job must not emit events or touch a new branch's revision.
	await sleep(40);
	assert.equal(events.some(event => event.kind === "settled" && event.id === running.id), false);
	assert.equal(events.filter(event => event.kind === "removed" && event.id === running.id).length, 1);
	assert.equal(manager.revision, afterReset);
	assert.ok(events.some(event => event.kind === "removed" && event.id === running.id && event.reason === "shutdown"));
	assert.ok(events.some(event => event.kind === "removed" && event.id === finished.id && event.reason === "shutdown"));
});

test("waitForSettle respects timeout, abort and completion", async t => {
	const { manager, dir } = setup(t);
	const long = manager.start("sleep 30", dir);
	assert.equal(await manager.waitForSettle(long.id, 30), false);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	assert.equal(await manager.waitForSettle(long.id, 1_000, controller.signal), false);
	await manager.stop(long.id, "user");
	assert.equal(await manager.waitForSettle(long.id, 1_000), true);
	const quick = manager.start("true", dir);
	await settled(manager, quick.id);
	assert.equal(await manager.waitForSettle(quick.id, 0), true);
	assert.equal(await manager.waitForSettle("missing", 10), false);
});

test("revision changes on output, settlement and list changes", async t => {
	const { manager, dir } = setup(t);
	const before = manager.revision;
	const job = manager.start("printf hi", dir);
	assert.ok(manager.revision > before);
	const afterStart = manager.revision;
	await settled(manager, job.id);
	assert.ok(manager.revision > afterStart);
	const afterSettle = manager.revision;
	manager.start("printf bye", dir);
	assert.ok(manager.revision > afterSettle);
});

test("unsafe control and bidi characters are rejected without silently altering commands", async t => {
	const { manager, dir } = setup(t);
	for (const command of [
		"printf 'ok'\rwhoami",
		"printf 'ok'\x1b[2J",
		"printf 'ok'\u202eevil",
		"printf\tok",
		"printf 'ok'\u2028next",
	]) {
		assert.throws(() => manager.start(command, dir), /control or bidirectional/i, JSON.stringify(command));
	}
	assert.throws(() => manager.start("true", `${dir}\n1`), /Working directory contains control or bidirectional/i);
	assert.equal(manager.list().length, 0);
	// Newlines remain allowed and are stored unchanged for an honest multi-line confirmation.
	const multiline = "printf 'a\\n'\nprintf 'b\\n'";
	const job = manager.start(multiline, dir);
	assert.equal(job.command, multiline);
	await settled(manager, job.id);
	assert.deepEqual(manager.read(job.id)!.lines, ["a", "b"]);
});

test("generation tokens reject starts after a reset", async t => {
	const { manager, dir } = setup(t);
	const generation = manager.generation;
	assert.throws(() => manager.start("true", dir, generation - 1), /session changed/i);
	assert.equal(manager.list().length, 0);
	manager.reset("tree");
	assert.ok(manager.generation > generation);
	assert.throws(() => manager.start("true", dir, generation), /session changed/i);
	assert.equal(manager.list().length, 0);
	const job = manager.start("true", dir, manager.generation);
	await settled(manager, job.id);
});
