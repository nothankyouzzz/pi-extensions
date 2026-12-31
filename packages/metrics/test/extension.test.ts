import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { assertFits } from "../../../test-utils/tui.ts";
import metrics from "../src/index.ts";
import { legacy, message, saved } from "./fixtures.ts";

function harness(t: TestContext, mode = "tui", worker = false) {
	const dir = mkdtempSync(fileURLToPath(new URL("prefs-", import.meta.url)));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir,
		PI_AGENT_ROLE: worker ? "worker" : "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(getAgentDir(), dir);

	let now = 0;
	const timers = new Map<object, () => void>();
	const intervals: number[] = [];
	const writes: string[] = [];
	t.mock.method(performance, "now", () => now);
	t.mock.method(globalThis, "setInterval", (tick: () => void, ms: number) => {
		intervals.push(ms);
		const handle = { unref() {} };
		timers.set(handle, tick);
		return handle;
	});
	t.mock.method(globalThis, "clearInterval", (handle: object) => timers.delete(handle));
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const commands = new Map<string, RegisteredCommand["handler"]>();
	const appended: { type: string; data: unknown }[] = [];
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const branch: SessionEntry[] = [];
	let overlay: Component;
	let closed = false;
	const ui = {
		theme: { fg: (tone: string, text: string) => tone + ":" + text },
		notify(text: string) { notices.push(text); },
		setStatus(name: string, value?: string) { writes.push(name); statuses.set(name, value); },
		async custom(factory: (...args: object[]) => Component) {
			overlay = factory(
				{ terminal: { rows: 24 }, requestRender() {} },
				{ fg: (_: string, s: string) => `\x1b[32m${s}\x1b[0m`, bold: (s: string) => s },
				{ matches: (data: string, key: string) => data === key },
				() => { closed = true; },
			);
		},
	};
	let sessionId = "current";
	const ctx = { ui, mode, hasUI: mode === "tui" || mode === "rpc",
		sessionManager: { getBranch: () => branch, getSessionId: () => sessionId },
		model: { provider: "one", id: "quick" }, thinkingLevel: "high" };
	const bind = () => metrics({
		on(name: string, handler: (event: unknown, ctx: unknown) => void) { handlers.set(name, handler); return () => handlers.delete(name); },
		registerCommand(name: string, command: RegisteredCommand) { commands.set(name, command.handler); },
		appendEntry(type: string, data: unknown) { appended.push({ type, data }); },
	} as unknown as ExtensionAPI);
	bind();

	const emit = (event: string, payload: unknown = {}) => handlers.get(event)!(payload, ctx);
	return {
		path: join(dir, "metrics.json"), branch, statuses, notices, appended, timers, intervals, writes, emit,
		command: (args: string, name = "metrics") => commands.get(name)!(args, ctx as unknown as ExtensionCommandContext),
		advance(ms: number) { now += ms; for (const tick of timers.values()) tick(); },
		start() {
			emit("turn_start");
			emit("before_provider_request", { payload: "private prompt" });
		},
		delta() {
			emit("message_update", { assistantMessageEvent: { partial: message, type: "text_delta", delta: "private delta" } });
		},
		finish() { emit("message_end", { message }); },
		hasBoundary: () => handlers.has("turn_end"),
		end() { handlers.get("turn_end")?.({ messageEntryId: "assistant" }, ctx); },
		reload(nextId = sessionId) {
			emit("session_shutdown", { reason: "reload" });
			handlers.clear();
			commands.clear();
			sessionId = nextId;
			bind();
			emit("session_start", { reason: "reload" });
		},
		render(width = 116) { return overlay.render(width); },
		key(data: string) { overlay.handleInput!(data); },
		closed: () => closed,
	};
}

test("default is in-memory only; the two statusline slots follow stream, branch and shutdown", t => {
	const h = harness(t);
	h.emit("session_start");
	h.start();
	assert.equal(h.timers.size, 1);
	h.advance(200);
	assert.equal(h.statuses.get("statusline:ttft"), "muted:prefill 200ms…");
	h.delta();
	h.advance(1_000);
	assert.equal(h.statuses.get("statusline:ttft"), "ttft 200ms");
	assert.match(h.statuses.get("statusline:tps")!, /^~.* t\/s /);
	assert.equal(h.hasBoundary(), false);
	h.finish();
	assert.equal(h.hasBoundary(), true);
	h.end();
	assert.equal(h.hasBoundary(), false);
	assert.equal(h.timers.size, 0);
	assert.equal(h.statuses.get("statusline:tps"), "100 t/s");
	assert.equal(h.appended.length, 0);
	assert.equal(existsSync(h.path), false);
	h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:ttft"), undefined);
	h.branch.push({ type: "message", id: "assistant", parentId: null, timestamp: "", message });
	h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:tps"), "100 t/s");
	h.start();
	h.emit("session_shutdown");
	assert.equal(h.timers.size, 0);
	assert.deepEqual([...h.statuses.values()], [undefined, undefined]);
});

test("reload retains completed in-memory measurements on the same branch without recording them", t => {
	const h = harness(t);
	h.emit("session_start");
	h.start();
	h.advance(200);
	h.delta();
	h.advance(1000);
	h.finish();
	h.branch.push({ type: "message", id: "assistant", parentId: null, timestamp: "", message });
	h.end();
	for (let i = 0; i < 2; i++) {
		h.reload();
		assert.equal(h.statuses.get("statusline:ttft"), "ttft 200ms");
		assert.equal(h.statuses.get("statusline:tps"), "100 t/s");
		assert.equal(h.timers.size, 0);
	}
	const entry = h.branch.pop()!;
	h.reload();
	assert.equal(h.statuses.get("statusline:ttft"), undefined);
	h.branch.push(entry);
	h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:tps"), "100 t/s");
	h.reload("different");
	assert.equal(h.statuses.get("statusline:tps"), undefined);
	assert.equal(h.statuses.get("statusline:ttft"), undefined);
	assert.equal(h.appended.length, 0);
	assert.equal(existsSync(h.path), false);
});

test("cleared samples and live timers do not come back after reload", async t => {
	const h = harness(t);
	h.emit("session_start");
	h.branch.push({ type: "message", id: "assistant", parentId: null, timestamp: "", message });
	h.start(); h.delta(); h.finish(); h.end();
	await h.command("clear");
	h.start();
	h.advance(250);
	h.reload();
	assert.equal(h.timers.size, 0);
	assert.equal(h.statuses.get("statusline:ttft"), undefined);
	assert.equal(h.statuses.get("statusline:tps"), undefined);
});

test("only first token and completion bypass the steady display clock", t => {
	const h = harness(t);
	h.emit("session_start");
	h.start();
	assert.equal(h.intervals.at(-1), 33);
	h.advance(330);
	h.delta();
	assert.equal(h.statuses.get("statusline:ttft"), "ttft 330ms");
	h.writes.length = 0;
	for (let i = 0; i < 80; i++) h.delta();
	assert.deepEqual(h.writes, []);
	h.advance(33);
	assert.deepEqual(h.writes, ["statusline:tps"]);
	h.advance(33);
	assert.equal(h.writes.length, 1, "an unchanged frame does not request another draw");
	h.advance(934);
	h.finish();
	assert.equal(h.statuses.get("statusline:tps"), "100 t/s");
	assert.equal(h.timers.size, 0);
});

test("custom cadence survives preference changes and invalid timers never start", async t => {
	const h = harness(t);
	writeFileSync(h.path, '{"refreshMs":50}');
	h.emit("session_start");
	h.start();
	assert.equal(h.intervals.at(-1), 50);
	await h.command("off");
	assert.equal(JSON.parse(readFileSync(h.path, "utf8")).refreshMs, 50);
	assert.equal(h.timers.size, 0);
	for (const invalid of ["33", 15, 20.5, 1001]) {
		writeFileSync(h.path, JSON.stringify({ refreshMs: invalid }));
		await h.command("on");
		assert.match(h.render().join("\n"), /Metrics unchanged/);
		h.key("e");
		assert.match(h.render().join("\n"), /refreshMs/);
		h.start();
		assert.equal(h.timers.size, 0);
	}
});

test("recording is opt-in, metadata-only, and clear never edits the session", async t => {
	const h = harness(t);
	h.branch.push(saved());
	h.emit("session_start");
	assert.equal(h.statuses.get("statusline:ttft"), "ttft 1.2s");
	await h.command("");
	assert.match(h.render()[0], /1 turn ·/);
	h.key("q");
	await h.command("persist on", "perf");
	h.start();
	h.emit("after_provider_response", { status: 429, headers: { foo: "private header" } });
	h.delta();
	h.advance(100);
	h.finish();
	assert.equal(h.appended.length, 0);
	h.end();
	h.end();
	assert.equal(h.appended.length, 1);
	assert.equal(h.appended[0].type, "model-metrics-turn");
	assert.doesNotMatch(JSON.stringify(h.appended), /private/);
	assert.equal(h.statuses.get("statusline:ttft"), "error:err 429 · 100ms");
	assert.equal(h.statuses.get("statusline:tps"), undefined);
	await h.command("clear");
	assert.equal(h.statuses.get("statusline:ttft"), undefined);
	assert.equal(h.branch.length, 1);
	h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:ttft"), "ttft 1.2s");
	h.start();
	h.finish();
	await h.command("persist off");
	h.end();
	assert.equal(h.appended.length, 1);
	assert.deepEqual(JSON.parse(readFileSync(h.path, "utf8")), { enabled: true, persist: false });
});

test("off stops collection, drops pending writes and never restarts from a stray delta", async t => {
	const h = harness(t);
	writeFileSync(h.path, '{"enabled":false,"persist":true}');
	h.emit("session_start");
	h.start();
	h.delta();
	assert.equal(h.timers.size, 0);
	await h.command("toggle");
	h.start();
	h.finish();
	await h.command("off");
	h.end();
	assert.equal(h.appended.length, 0);
	assert.deepEqual([...h.statuses.values()], [undefined, undefined]);
	await h.command("on");
	h.start();
	await h.command("off");
	h.delta();
	h.finish();
	h.end();
	assert.equal(h.timers.size, 0);
	assert.equal(h.appended.length, 0);
	assert.deepEqual(JSON.parse(readFileSync(h.path, "utf8")), { enabled: false, persist: true });
});

test("bad preferences are visible and never overwritten by a command", async t => {
	const h = harness(t);
	writeFileSync(h.path, "{oops");
	h.emit("session_start");
	h.start();
	assert.equal(h.timers.size, 0);
	assert.match(h.notices[0], /disabled.*metrics.json/);
	await h.command("on");
	assert.match(h.render().join("\n"), /Metrics unchanged/);
	assert.equal(readFileSync(h.path, "utf8"), "{oops");
	writeFileSync(h.path, '{"enabled":"false"}');
	await h.command("persist on");
	h.key("e");
	assert.match(h.render().join("\n"), /boolean/);
	rmSync(h.path);
	await h.command("on");
	h.start();
	assert.equal(h.timers.size, 1);
	h.emit("agent_settled");
	assert.equal(h.timers.size, 0);
});

for (const mode of ["print", "json", "rpc", "worker"]) {
	test(`${mode} does not collect, publish or change settings`, async t => {
		const h = mode === "worker" ? harness(t, "tui", true) : harness(t, mode);
		h.emit("session_start");
		await h.command("persist on");
		h.start();
		h.delta();
		assert.equal(h.timers.size, 0);
		h.finish();
		h.end();
		h.emit("session_shutdown");
		assert.equal(h.statuses.size, 0);
		assert.equal(h.appended.length, 0);
		assert.equal(existsSync(h.path), false);
	});
}

test("only ambiguous models need their provider in a narrow table; saved labels cannot recolor rows", async t => {
	const h = harness(t);
	for (const provider of ["one", "two"]) h.branch.push(saved({ ...legacy, provider, model: "same" }));
	h.branch.push(saved({ ...legacy, provider: "a-very-long-provider-name", model: "\x1b[31munique-model\x1b[39m" }));
	h.emit("session_start");
	await h.command("", "perf");
	const table = h.render(80).join("\n");
	assert.doesNotMatch(table, /\x1b\[31m/);
	const summary = stripTerminalSequences(table).split("Recent Requests")[0];
	assert.match(summary, /one\/same.+\n.*two\/same.+\n.*unique-model/);
});

test("performance charts follow only the latest model, and request headings stay visible when scrolling", async t => {
	const h = harness(t);
	for (let i = 0; i < 50; i++) h.branch.push(saved({
		...legacy, provider: i % 2 ? "two" : "one", model: "same", timestamp: legacy.timestamp + i * 1000,
		decodeTps: i === 47 ? 100 : 30, ttftMs: i === 47 ? 2200 : 800,
	}));
	h.emit("session_start");
	await h.command("", "perf");
	const draw = () => h.render(114).map(stripTerminalSequences);
	const rows = draw();
	assert.match(rows[1], /Latest +two\/same/);
	assert.match(rows[2], /First token +800ms.+█▄ +Decode +30\.0 t\/s.+█▃/);
	assert.match(rows.join("\n"), /one\/same/);
	h.key("\x1b[6~");
	const paged = draw();
	assert.match(paged[1], /Time +Model +Effort/);
	const time = paged[2].match(/\d\d:\d\d:\d\d/)![0];
	h.key("d");
	const detailed = draw();
	assert.match(detailed[1], /Time +Model +Effort/);
	assert.ok(detailed[2].includes(time));
	assert.match(detailed.join("\n"), /Cache read 34/);
	h.key("d");
	assert.deepEqual(draw(), paged);
	h.key("\x1b[H");
	assert.deepEqual(draw(), rows);
	for (let width = 1; width <= 118; width++) assertFits(h.render(width), width, 22);
});

test("overlay stays within narrow widths, scrolls, exposes token splits, clears and closes", async t => {
	const h = harness(t);
	for (let i = 0; i < 24; i++) h.branch.push(saved({ ...legacy, model: "模型 ⚡ " + "x".repeat(80) }));
	h.emit("session_start");
	await h.command("", "perf");
	for (const width of [0, 1, 3, 8, 12, 23, 48, 80, 104, 116]) {
		const rows = h.render(width);
		assertFits(rows, width, 22);
	}
	const top = h.render().join("\n");
	assert.match(top, /Per-Model Summary/);
	assert.match(top, /Recent Requests/);
	h.key("j");
	assert.notEqual(h.render().join("\n"), top);
	h.key("k");
	assert.equal(h.render().join("\n"), top);
	h.key("\x1b[6~");
	assert.doesNotMatch(h.render().join("\n"), /Per-Model Summary/);
	h.key("\x1b[5~");
	h.render();
	h.key("d");
	assert.match(h.render().join("\n"), /Cache read 34 \/ write 56/);
	h.key("c");
	assert.match(h.render().join("\n"), /No assistant requests/);
	assert.equal(h.statuses.get("statusline:tps"), undefined);
	h.key("q");
	assert.ok(h.closed());
});
