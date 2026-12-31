import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { trackActivity, interactivePool, previewUpdates } from "../dist/binding.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { callHost, type PoolOptions, type WorkerInfo, type WorkerOptions, WorkerPool } from "../dist/index.js";

test("busy count is scoped to a pool and changes only at work boundaries", () => {
	const counts: number[] = [];
	let updates = 0;
	const opts = trackActivity({ onRequest: async () => {}, onChange: () => { updates++; } }, n => counts.push(n));
	const update = (id: string, state: WorkerInfo["state"]) => opts.onChange!({ id, state, cwd: "/", text: "", events: [] });
	update("first", "starting");
	for (let n = 0; n < 100; ++n) update("first", "working");
	update("other", "starting");
	update("other", "failed");
	update("first", "idle");
	update("first", "stopped");
	assert.deepEqual(counts, [1, 2, 1, 0]);
	assert.equal(updates, 105);
});

test("content notifications coalesce only for the selected preview and stop on dispose", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const content = previewUpdates();
	let frames = 0;
	const off = content.watch(() => "active", () => frames++);
	content.changed("other");
	t.mock.timers.tick(20);
	assert.equal(frames, 0);
	for (let i = 0; i < 1000; i++) content.changed("active");
	t.mock.timers.tick(20);
	assert.equal(frames, 1);
	content.changed("active");
	off();
	t.mock.timers.tick(20);
	assert.equal(frames, 1);
});

test("interactive workers publish transitions but never stream private content to the activity bus", () => {
	const stream: unknown[] = [], slots: unknown[] = [];
	const pi = { events: { emit: (_: string, value: unknown) => stream.push(value) } } as unknown as ExtensionAPI;
	const ctx = { mode: "tui", ui: { setStatus: (_: string, v: unknown) => slots.push(v) } } as unknown as ExtensionContext;
	const options = interactivePool(pi, ctx, "swarm", { onRequest: async () => {} });
	assert.ok(options.capturePreview);
	for (const state of ["starting", "working", "working", "idle", "stopped"] as const) {
		options.onChange!({ id: "reader", state, text: "private", events: ["private"], cwd: "/private/path" });
	}
	assert.equal(stream.length, 4);
	assert.doesNotMatch(JSON.stringify(stream), /private/);
	assert.deepEqual(slots, ["swarm 1", undefined]);
});

function gate() {
	let open!: () => void;
	const wait = new Promise<void>(resolve => { open = resolve; });
	return { open, wait };
}

function setup(t: TestContext, overrides: Partial<PoolOptions> = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "workers-test-"));
	const pool = new WorkerPool({
		command: process.execPath,
		args: [join(import.meta.dirname, "peer.ts")],
		onRequest: async () => { throw new Error("Unexpected request"); },
		...overrides,
	});
	const options: WorkerOptions = {
		id: "alpha", kind: "subagent", cwd, tools: ["read", "send_message"],
		extension: join(cwd, "own extension.ts"), system: "private instructions",
		env: { HOME: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1" },
	};
	t.after(async () => {
		await pool.close();
		rmSync(cwd, { force: true, recursive: true });
	});
	const wait = async (id = options.id) => (await pool.wait([id], { timeoutMs: 3000 }))[0];
	return { pool, options, wait };
}

interface Inspection {
	args: string[];
	cwd: string;
	systemFile: string;
	system: string;
	mode: number;
	speed?: string;
	role: string;
	kind: string;
	id: string;
}

const value = (args: string[], key: string) => args[args.indexOf(key) + 1];

test("reserves synchronously, starts privately and resumes the reported worker session, not the fork source", async t => {
	const inspected: Inspection[] = [];
	const models: unknown[] = [];
	const settled: WorkerInfo[] = [];
	const { options, pool, wait } = setup(t, {
		onRequest: async (_id, action, payload) => {
			if (action === "inspect") inspected.push(payload as Inspection);
			if (action === "model") models.push(payload);
		},
		onSettled: info => settled.push(info),
	});
	options.env = { ...options.env, SCENARIO: "inspect", PI_TEAM_ID: "impostor", PI_AGENT_ROLE: "parent" };
	options.fork = join(options.cwd, "source.jsonl");
	options.sessionDir = join(options.cwd, "storage");
	options.model = "stub/first";
	options.thinking = "high";
	options.system = join(options.cwd, "literal.md");
	const task = "/must-not-run\n@$()";
	const accepted = pool.start(options, task);
	assert.equal(pool.get("alpha")?.state, "starting");
	await assert.rejects(pool.start(options, "duplicate"), /already exists/);
	await accepted;
	assert.equal((await wait()).text, task);
	const [{ args, cwd, systemFile, system, mode, role, kind, id }] = inspected;
	assert.deepEqual([role, kind, id, cwd], ["worker", "subagent", "alpha", options.cwd]);
	assert.equal(system, options.system);
	if (process.platform !== "win32") assert.equal(mode, 0o600);
	assert.equal(existsSync(systemFile), false);
	assert.equal(args.includes(system), false);
	assert.equal(args.includes(task), false);
	assert.equal(value(args, "--mode"), "rpc");
	assert.equal(value(args, "--extension"), options.extension);
	assert.equal(value(args, "--tools"), "read,send_message");
	assert.equal(value(args, "--thinking"), options.thinking);
	assert.equal(value(args, "--fork"), options.fork);
	assert.equal(value(args, "--session-dir"), options.sessionDir);
	assert.ok(args.includes("--no-approve") && args.includes("--no-mcp") && !args.includes("--no-extensions"));
	await assert.rejects(pool.setModel(id, "stub/refuse"), /rejected/);
	assert.equal(pool.get(id)?.model, "stub/first");
	await pool.setModel(id, "stub/vendor/path");
	assert.deepEqual(models, [{ provider: "stub", modelId: "vendor/path" }]);
	await pool.send(id, "crash");
	const crashed = await wait();
	assert.equal(crashed.state, "failed");
	assert.match(crashed.error!, /23/);
	assert.equal(crashed.pid, undefined);
	await pool.send(id, "again");
	assert.equal((await wait()).text, "again");
	assert.equal(value(inspected[1].args, "--session"), crashed.sessionFile);
	assert.equal(value(inspected[1].args, "--model"), "stub/vendor/path");
	assert.equal(inspected[1].args.includes("--fork"), false);
	assert.deepEqual(settled.map(info => info.state), ["idle", "failed", "idle"]);
});

test("confirmed session copies reject clamped effort and disclose no raw provider errors on incompatible replay", async t => {
	const { options, pool, wait } = setup(t);
	const saved = { ...options, model: "stub/one", thinking: "high", confirmedFork: true, sessionDir: options.cwd,
		fork: join(options.cwd, "snapshot.tmp") };
	await assert.rejects(pool.start({ ...saved, fork: undefined }, "task"), /requires a snapshot/);
	await assert.rejects(pool.start({ ...saved, env: { ...saved.env, SCENARIO: "clamped" } }, "task"), /thinking level/);
	await pool.kill(options.id);
	await assert.rejects(pool.start({ ...saved, sessionDir: join(options.cwd, "elsewhere") }, "task"), /private session copy/);
	await pool.kill(options.id);
	await pool.start(saved, "error");
	const result = await wait();
	assert.match(result.error!, /encrypted reasoning/);
	assert.doesNotMatch(result.error!, /sensitive/);
	await assert.rejects(pool.send(options.id, "refuse"), /encrypted reasoning/);
});

test("worker speed requires child provider confirmation on every start, never inherited environment", async t => {
	const { options, pool, wait } = setup(t, {
		onRequest: async (_, action, value) => {
			assert.equal(action, "inspect");
			assert.equal((value as Inspection).speed, undefined);
		},
	});
	const env = { ...options.env, SCENARIO: "speed" };
	await assert.rejects(pool.start({ ...options, speed: "bad" as "fast" }, "fail"), /Invalid worker speed/);
	await assert.rejects(pool.start({ ...options, speed: "fast" }, "fail"), /fast is unavailable/);
	await pool.kill(options.id);
	await assert.rejects(pool.start({ ...options, env, speed: "ultrafast" }, "fail"), /ultrafast is unavailable/);
	await pool.kill(options.id);
	await pool.start({ ...options, env, speed: "fast" }, "stop");
	await wait();
	await pool.kill(options.id);
	await pool.start({ ...options, env, speed: "fast" }, "crash");
	assert.equal((await wait()).state, "failed");
	await pool.send(options.id, "again");
	assert.equal((await wait()).text, "again");
	await assert.rejects(pool.setModel(options.id, "stub/two"), /accelerated/);
	await pool.kill(options.id);
	for (const speed of [undefined, "standard"] as const) {
		await pool.start({ ...options, speed, env: { ...env, SCENARIO: "inspect", PI_WORKER_SPEED: "ultrafast" } }, "handled");
		assert.equal((await wait()).state, "idle");
		await pool.kill(options.id);
	}
});

test("empty tools disable all defaults and MCP requires explicit opt-in", async t => {
	const inspections: Inspection[] = [];
	const { options, pool } = setup(t, {
		onRequest: async (_id, _action, payload) => inspections.push(payload as Inspection),
	});
	const env = { ...options.env, SCENARIO: "inspect" };
	await pool.start({ ...options, kind: "swarm", tools: [], env }, "handled");
	await pool.start({ ...options, id: "beta", tools: ["read", "mcp__test__list"], mcp: true, env }, "handled");
	assert.equal(inspections[0].kind, "swarm");
	assert.ok(inspections[0].args.includes("--no-tools"));
	assert.ok(inspections[0].args.includes("--no-mcp"));
	assert.equal(value(inspections[1].args, "--tools"), "read,mcp__test__list");
	assert.ok(!inspections[1].args.includes("--no-mcp"));
});

test("the opt-in local preview keeps ordered display data out of model-facing worker snapshots", async t => {
	const changes: WorkerInfo[] = [];
	const { pool, wait, options } = setup(t, { capturePreview: true, onChange: item => changes.push(item) });
	await pool.start(options, "preview");
	assert.equal((await wait()).text, "Verified");
	const view = pool.transcript("alpha")!;
	assert.deepEqual(view.entries.map(item => item.kind), ["user", "assistant", "tool", "assistant"]);
	assert.equal(view.streaming, false);
	assert.doesNotMatch(JSON.stringify(changes), /README\.md|Check the project|tool output|hidden|sensitive/);
	assert.doesNotMatch(JSON.stringify(view), /hidden|sensitive|Worker instruction/);
	assert.match(JSON.stringify(view), /tool output/);
	await pool.kill("alpha");
	assert.equal(pool.transcript("alpha"), undefined);
});

test("a content subscriber avoids partial snapshots without delaying settlement", async t => {
	const updates: string[] = [], changes: WorkerInfo[] = [], settled: WorkerInfo[] = [];
	const { pool, options, wait } = setup(t, {
		onContent: id => updates.push(id), onChange: info => changes.push(info), onSettled: info => settled.push(info),
		onRequest: async () => {},
	});
	await pool.start(options, "stream");
	const result = await wait();
	assert.ok(updates.length && updates.every(id => id === options.id));
	assert.ok(!changes.some(info => info.text === "partial"));
	assert.deepEqual(settled, [result]);
});

test("a prompt acknowledgement after a delta publishes state, not the unfinished reply", async t => {
	const release = gate();
	const changes: WorkerInfo[] = [], settled: WorkerInfo[] = [];
	const { pool, options, wait } = setup(t, {
		onContent: () => {}, onChange: info => changes.push(info), onSettled: info => settled.push(info),
		onRequest: () => release.wait,
	});
	try {
		await pool.start(options, "late-ack");
		assert.equal(pool.get(options.id)?.text, "partial", "preview is live");
		assert.equal(changes.at(-1)?.events.at(-1), "Accepted");
		assert.equal(changes.at(-1)?.text, "", "state changes do not publish partial content");
		assert.deepEqual(settled, []);
	} finally { release.open(); }
	const result = await wait();
	assert.equal(result.text, "complete");
	assert.deepEqual(settled, [result]);
});

test("only session settlement completes work; malformed and interleaved records do not leak tool or thinking data", async t => {
	const paused = gate(), release = gate();
	const changes: WorkerInfo[] = [], settled: WorkerInfo[] = [];
	const { pool, options, wait } = setup(t, {
		onRequest: async () => { paused.open(); await release.wait; },
		onChange: info => changes.push(info), onSettled: info => settled.push(info),
	});
	await pool.start(options, "stream");
	await paused.wait;
	assert.equal(pool.get("alpha")?.state, "working");
	assert.equal(settled.length, 0);
	await assert.rejects(pool.setModel("alpha", "stub/blocked"), /idle/);
	release.open();
	const info = await wait();
	assert.equal(info.state, "idle");
	assert.equal(info.text, "A\u2028B\u2029C🥝");
	assert.ok(info.events.includes("Started read"));
	assert.ok(changes.some(c => c.text === "partial"));
	assert.doesNotMatch(JSON.stringify(changes), /sensitive/);
	assert.equal(pool.transcript("alpha"), undefined, "capture is off by default");
	assert.deepEqual(settled, [info]);
	await pool.send("alpha", "long");
	const long = await wait();
	assert.equal(long.events.length, 16);
	assert.ok(long.text.endsWith("end") && long.text.length <= 32_000);
});

test("busy prompts queue; fast settlement before ACK, handled prompts and UI dialogs all finish", async t => {
	const settled: WorkerInfo[] = [];
	const { pool, options, wait } = setup(t, { onSettled: info => settled.push(info) });
	const first = pool.start(options, "hold");
	const second = pool.send("alpha", "done");
	await Promise.all([first, second]);
	assert.equal((await wait()).text, "done");
	for (const task of ["early", "handled", "dialog"]) {
		await pool.send("alpha", task);
		assert.equal((await wait()).state, "idle");
	}
	assert.deepEqual(settled.map(s => s.text), ["done", "instant", "", "declined"]);
});

test("an upward report can steer a busy nested parent rather than queue a new assignment", async t => {
	const { pool, options, wait } = setup(t);
	await pool.start(options, "hold");
	await pool.send("alpha", "report", "steer");
	assert.equal((await wait()).text, "report");
});

test("wait observes any/all, cancellation, timeout, kill, reuse and close without auto-delivery on cancellation", async t => {
	const settled: WorkerInfo[] = [];
	const { pool, options } = setup(t, { onSettled: info => settled.push(info) });
	await pool.start(options, "hold");
	await pool.start({ ...options, id: "beta" }, "hold");
	const ids = ["beta", "alpha"];
	assert.deepEqual((await pool.wait(ids, { timeoutMs: 5 })).map(i => i.state), ["working", "working"]);
	const ctrl = new AbortController();
	const waiting = pool.wait(ids, { signal: ctrl.signal });
	ctrl.abort();
	await assert.rejects(waiting, { name: "AbortError" });
	await assert.rejects(pool.wait(ids, { signal: ctrl.signal }), { name: "AbortError" });
	const any = pool.wait(ids, { mode: "any" });
	const all = pool.wait(ids);
	await pool.send("alpha", "wake");
	assert.deepEqual((await any).map(i => i.state), ["working", "idle"]);
	await pool.kill("beta");
	assert.deepEqual((await all).map(i => i.state), ["stopped", "idle"]);
	await assert.rejects(pool.send("beta", "late"), /Unknown/);
	await pool.start({ ...options, id: "beta" }, "hold");
	await Promise.all([pool.close(), pool.close()]);
	assert.equal(settled.length, 1);
	assert.deepEqual(pool.list(), []);
	await assert.rejects(pool.start(options, "late"), /closed/);
});

test("separate IPC handles concurrent results, bound caller, errors, timeouts and cancellation without lingering listeners", async t => {
	const aborted: string[] = [], requests: string[] = [];
	const release = gate();
	const { pool, options, wait } = setup(t, {
		onRequest: async (from, action, payload, signal) => {
			if (action === "barrier") return;
			requests.push(`${from}:${action}`);
			if (action === "slow") { await release.wait; return from; }
			if (action === "fast") { release.open(); return payload; }
			if (action === "denied") throw new Error("not allowed");
			return new Promise(resolve => signal.addEventListener("abort", () => { aborted.push(action); resolve("late"); }));
		},
	});
	await pool.start(options, "ipc");
	const output = JSON.parse((await wait()).text);
	assert.deepEqual(output.batched, ["alpha", 123]);
	assert.equal(output.rejected, "not allowed");
	assert.equal(output.cancelled, "AbortError");
	assert.match(output.timeout, /timed out/);
	assert.deepEqual(output.after, output.baseline);
	assert.deepEqual(requests, ["slow", "fast", "denied", "cancel", "timeout"].map(a => `alpha:${a}`));
	assert.deepEqual(aborted, ["cancel", "timeout"]);
	await assert.rejects(callHost("no-parent", {}), /No worker host/);
});

test("disconnect rejects the worker call and aborts in-flight host work", async t => {
	const pending = gate();
	let cancelled = false;
	const { pool, options } = setup(t, {
		onRequest: async (_id, _action, _payload, signal) => {
			pending.open();
			return new Promise(resolve => signal.addEventListener("abort", () => { cancelled = true; resolve(undefined); }));
		},
	});
	await pool.start(options, "pending");
	await pending.wait;
	await pool.kill("alpha");
	assert.equal(cancelled, true);
	assert.match(readFileSync(join(options.cwd, "disconnect.txt"), "utf8"), /disconnected/);
});

test("invalid permissions, launch failures, model mismatch and rejected prompts do not send settlement notifications", async t => {
	const results: WorkerInfo[] = [];
	const { pool, options } = setup(t, { onSettled: info => results.push(info) });
	for (const name of ["read,bash", "+read", "-read", "*"]) {
		await assert.rejects(pool.start({ ...options, tools: [name] }, "oops"), /individual names/);
	}
	await assert.rejects(pool.start({ ...options, model: "--approve" }, "oops"), /provider/);
	await assert.rejects(pool.start({ ...options, extension: "relative" }, "oops"), /absolute/);
	assert.equal(pool.list().length, 0);
	const missing = setup(t, { command: join(options.cwd, "not-found") });
	await assert.rejects(missing.pool.start(options, "oops"), /ENOENT/);
	for (const [scenario, expected] of [["startup-error", /17/], ["fuzzy", /match/], ["normal", /rejected/]] as const) {
		const env = { ...options.env, SCENARIO: scenario };
		await assert.rejects(pool.start({ ...options, model: "stub/exact", env }, "refuse"), expected);
		assert.equal(pool.get("alpha")?.state, "failed");
		await pool.kill("alpha");
	}
	assert.equal(results.length, 0);
});

test("prompt deadline rejects and cleans up; immediate kill during startup is safe", async t => {
	const ready = gate();
	const { pool, options } = setup(t, { onRequest: async () => ready.open() });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const rejected = assert.rejects(pool.start(options, "silence"), /timed out/);
	await ready.wait;
	t.mock.timers.tick(60_000);
	t.mock.timers.reset();
	await rejected;
	await pool.kill("alpha");
	const aborted = assert.rejects(pool.start(options, "hold"), /stopped/);
	await pool.kill("alpha");
	await aborted;
});

test("aborted and failed assistant runs signal failure once, retain no provider diagnostics and can restart", async t => {
	const settled: WorkerInfo[] = [];
	const { pool, options, wait } = setup(t, { onSettled: info => settled.push(info) });
	await pool.start(options, "aborted");
	assert.match((await wait()).error!, /aborted/);
	await pool.send("alpha", "error");
	assert.equal((await wait()).state, "failed");
	await pool.send("alpha", "recovered");
	assert.equal((await wait()).text, "recovered");
	assert.deepEqual(settled.map(i => i.state), ["failed", "failed", "idle"]);
	assert.doesNotMatch(JSON.stringify(settled), /sensitive/);
});

test("idle exit transitions to stopped and onSettled can send another prompt", async t => {
	const stopped = gate(), again = gate();
	const { pool, options, wait } = setup(t, {
		onChange: info => { if (info.state === "stopped") stopped.open(); },
		onSettled: info => { if (info.text === "next") void pool.send(info.id, "last").then(again.open); },
	});
	await pool.start(options, "stop");
	await stopped.wait;
	assert.equal(pool.get("alpha")?.state, "stopped");
	await pool.send("alpha", "next");
	await again.wait;
	assert.equal((await wait()).text, "last");
});

test("teardown does not wait for inherited stdout and escalates when EOF and SIGTERM are ignored", async t => {
	const { pool, options, wait } = setup(t);
	await pool.start(options, "background");
	assert.equal((await wait()).state, "idle");
	const start = Date.now();
	await pool.kill("alpha");
	assert.ok(Date.now() - start < 2000, "waited for an unrelated descendant");
	await pool.start(options, "stubborn");
	const pid = pool.get("alpha")!.pid!;
	await pool.close();
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
