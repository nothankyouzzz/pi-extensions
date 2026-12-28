import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import { RECAP_IDLE_MS, RECAP_ON_RETURN_FLAG, registerRecap } from "../src/recap.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function addTurn(sm: SessionManager, prefix: string, error: boolean) {
	const user = sm.appendMessage({ role: "user", content: `${prefix} TOP SECRET PROMPT`, timestamp: 1 });
	const assistant = sm.appendMessage({
		role: "assistant", content: [{ type: "text", text: `${prefix} SECRET REPLY` }],
		api: "fixture", provider: "local", model: "fixture", stopReason: "stop", usage, timestamp: 2,
	} as never);
	const result = sm.appendMessage({ role: "toolResult", toolCallId: `${prefix}-call`, toolName: "edit",
		content: [{ type: "text", text: `${prefix} SECRET TOOL` }], isError: error, timestamp: 3 });
	return { user, assistant, result };
}

function harness(t: TestContext, options: {
	session?: SessionManager; enabled?: boolean; mode?: "tui" | "rpc" | "print" | "json"; idleMs?: number;
} = {}) {
	const session = options.session ?? SessionManager.inMemory("/tmp");
	const clock = { now: 1_000_000 };
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => void)[]>();
	const subscriptions = new Map<string, Set<(data: unknown) => void>>();
	const defaults = new Map<string, boolean | string | undefined>();
	const overrides = new Map<string, boolean | string | undefined>();
	const notices: { text: string; level: string }[] = [];
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
	let overlay: { render(width: number): string[]; handleInput?(data: string): void } | undefined;
	let appendCalls = 0;
	const events = {
		emit(channel: string, data: unknown) {
			for (const handler of [...(subscriptions.get(channel) ?? [])]) handler(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			let set = subscriptions.get(channel);
			if (!set) subscriptions.set(channel, set = new Set());
			set.add(handler);
			return () => { set.delete(handler); };
		},
	};
	const pi = {
		events,
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerFlag(name: string, config: { default?: boolean | string }) { defaults.set(name, config.default); },
		getFlag(name: string) { return overrides.has(name) ? overrides.get(name) : defaults.get(name); },
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			if (name === "recap") command = options;
		},
		appendEntry() { appendCalls++; throw new Error("recap must not write transcript entries"); },
	} as unknown as ExtensionAPI;
	if (options.enabled) overrides.set(RECAP_ON_RETURN_FLAG, true);
	registerRecap(pi, { idleMs: options.idleMs ?? RECAP_IDLE_MS, now: () => clock.now });
	const mode = options.mode ?? "tui";
	const ui = {
		notify(text: string, level = "info") { notices.push({ text, level }); },
		custom(factory: (...args: unknown[]) => unknown, _options: unknown) {
			return new Promise(resolve => {
				overlay = factory(
					{ terminal: { rows: 26 }, requestRender() {} },
					theme, keys, (value: unknown) => resolve(value),
				) as typeof overlay;
			});
		},
	};
	const ctx = {
		mode, hasUI: mode === "tui" || mode === "rpc", sessionManager: session, ui,
	} as unknown as ExtensionCommandContext;
	const emit = (event: string, payload: unknown = {}) => {
		for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
	};
	const publish = (item: Record<string, unknown>) => events.emit("pi.activity.v1", item);
	const run = (args = "") => {
		assert.ok(command, "recap command should be registered");
		return command.handler(args, ctx);
	};
	const draw = (width = 90) => overlay!.render(width).map(stripTerminalSequences).join("\n");
	const key = (data: string) => overlay!.handleInput!(data);
	return { session, clock, notices, emit, publish, run, draw, key, ctx, appendCalls: () => appendCalls };
}

test("flag off keeps resume, idle and branch lifecycle silent; manual /recap stays local", async (t) => {
	const sm = SessionManager.inMemory("/tmp");
	addTurn(sm, "first", true);
	const h = harness(t, { session: sm, mode: "rpc" });
	const before = JSON.stringify(sm.getEntries());
	h.emit("session_start", { reason: "resume" });
	assert.equal(h.notices.length, 0);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS + 1;
	h.emit("input", { text: "next", source: "interactive" });
	assert.equal(h.notices.length, 0);
	await h.run("");
	assert.equal(h.notices.length, 1);
	assert.equal(h.notices[0].level, "info");
	assert.equal(h.notices[0].text, "1 tool results · 0 successful edits/writes · 1 errors");
	assert.equal(JSON.stringify(sm.getEntries()), before);
	assert.equal(h.appendCalls(), 0);
});

test("recap writes its text summary to stderr in JSON mode and stdout in print mode", async (t) => {
	const sm = SessionManager.inMemory("/tmp");
	addTurn(sm, "mode", true);
	const before = JSON.stringify(sm.getEntries());
	const json = harness(t, { session: sm, mode: "json" });
	const err: string[] = [];
	const errSpy = t.mock.method(process.stderr, "write", (text: string) => { err.push(text); return true; });
	try { await json.run(""); } finally { errSpy.mock.restore(); }
	assert.equal(err.length, 1);
	assert.match(err[0], /^1 tool results · 0 successful edits\/writes · 1 errors\n$/);
	assert.doesNotMatch(err[0], /SECRET/);
	assert.equal(json.notices.length, 0);
	assert.equal(JSON.stringify(sm.getEntries()), before);

	const print = harness(t, { session: sm, mode: "print" });
	const out: string[] = [];
	const outSpy = t.mock.method(process.stdout, "write", (text: string) => { out.push(text); return true; });
	try { await print.run(""); } finally { outSpy.mock.restore(); }
	assert.deepEqual(out, ["1 tool results · 0 successful edits/writes · 1 errors\n"]);
});

test("opt-in resume notice reports counts only, dedupes an unchanged idle return and never leaks text", (t) => {
	const sm = SessionManager.inMemory("/tmp");
	addTurn(sm, "branch", true);
	const h = harness(t, { session: sm, enabled: true });
	const before = JSON.stringify(sm.getEntries());
	h.publish({ source: "plan", id: "current", label: "SECRET PLAN LABEL", state: "waiting", detail: "SECRET PROMPT DETAIL" });
	h.emit("session_start", { reason: "resume" });
	assert.equal(h.notices.length, 1);
	assert.equal(h.notices[0].level, "info");
	assert.equal(h.notices[0].text, "Recap after resume: last question and reply available · 1 tool result (1 error) · 1 open decision · /recap");
	assert.doesNotMatch(h.notices[0].text, /TOP SECRET|SECRET REPLY|SECRET TOOL|SECRET PLAN|SECRET PROMPT/);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "TOP SECRET NEXT PROMPT", source: "interactive" });
	assert.equal(h.notices.length, 1);
	assert.equal(JSON.stringify(sm.getEntries()), before);
	assert.equal(h.appendCalls(), 0);
});

test("idle return waits for the threshold, fires once per run and ignores extension or steer input", (t) => {
	const sm = SessionManager.inMemory("/tmp");
	addTurn(sm, "first", true);
	const h = harness(t, { session: sm, enabled: true });
	h.emit("session_start", { reason: "new" });
	assert.equal(h.notices.length, 0);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS - 1000;
	h.emit("input", { text: "early return", source: "interactive" });
	assert.equal(h.notices.length, 0);
	h.emit("agent_start", {});
	addTurn(sm, "second", false);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "extension", source: "extension" });
	h.emit("input", { text: "steer", source: "interactive", streamingBehavior: "steer" });
	assert.equal(h.notices.length, 0);
	h.emit("input", { text: "TOP SECRET NEXT PROMPT", source: "interactive" });
	assert.equal(h.notices.length, 1);
	assert.equal(h.notices[0].text, "Recap after idle: last question and reply available · 1 tool result · 1 successful edit/write · /recap");
	assert.doesNotMatch(h.notices[0].text, /TOP SECRET|SECRET REPLY|SECRET TOOL/);
	h.emit("input", { text: "still back", source: "interactive" });
	assert.equal(h.notices.length, 1);
	h.emit("agent_start", {});
	addTurn(sm, "third", true);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "back again", source: "interactive" });
	assert.equal(h.notices.length, 2);
	assert.match(h.notices[1].text, /^Recap after idle: .*1 tool result \(1 error\)/);
});

test("branch switch resets stale idle and activity metadata; /recap report reads the new branch", async (t) => {
	const sm = SessionManager.inMemory("/tmp");
	const root = addTurn(sm, "root", false);
	sm.branch(root.assistant);
	addTurn(sm, "alpha", true);
	const leafA = sm.getLeafId();
	assert.ok(leafA);
	sm.branch(root.assistant);
	addTurn(sm, "beta", false);
	const leafB = sm.getLeafId();
	assert.ok(leafB);
	sm.branch(leafA);
	const h = harness(t, { session: sm, enabled: true });
	h.publish({ source: "plan", id: "current", label: "Old decision", state: "waiting", detail: "Stale" });
	h.emit("session_start", { reason: "resume" });
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0].text, /1 tool result \(1 error\).*1 open decision/);
	sm.branch(leafB);
	h.emit("session_tree", {});
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "beta follow-up", source: "interactive" });
	assert.equal(h.notices.length, 2);
	assert.equal(h.notices[1].text, "Recap after idle: last question and reply available · 1 tool result · 1 successful edit/write · /recap");
	const before = JSON.stringify(sm.getEntries());
	const opened = h.run("");
	assert.match(h.draw(), /Recap · Current branch/);
	assert.match(h.draw(), /beta TOP SECRET PROMPT/);
	assert.match(h.draw(), /beta SECRET REPLY/);
	assert.match(h.draw(), /No open decisions reported/);
	assert.doesNotMatch(h.draw(), /Old decision|alpha SECRET/);
	h.key("\x1b");
	await opened;
	h.publish({ source: "plan", id: "current", label: "Plan review", state: "waiting", detail: "Approve, revise or cancel" });
	const reopened = h.run("");
	assert.match(h.draw(), /Open decisions/);
	assert.match(h.draw(), /\[plan\] Plan review — Approve, revise or cancel \(waiting\)/);
	h.key("\x1b");
	await reopened;
	assert.equal(JSON.stringify(sm.getEntries()), before);
	assert.equal(h.appendCalls(), 0);
});

test("command toggle controls notices for this session and shutdown clears state", async (t) => {
	const sm = SessionManager.inMemory("/tmp");
	addTurn(sm, "toggle", true);
	const h = harness(t, { session: sm });
	h.emit("session_start", { reason: "new" });
	assert.equal(h.notices.length, 0);
	await h.run("--recap-on-return");
	assert.match(h.notices[0].text, /enabled for this session/);
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "back", source: "interactive" });
	assert.equal(h.notices.length, 2);
	assert.match(h.notices[1].text, /^Recap after idle: .*1 tool result \(1 error\)/);
	await h.run("--no-recap-on-return");
	assert.match(h.notices[2].text, /disabled/);
	h.emit("agent_start", {});
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "back again", source: "interactive" });
	assert.equal(h.notices.length, 3);
	h.emit("session_shutdown", {});
	h.publish({ source: "plan", id: "current", label: "Plan review", state: "waiting", detail: "Approve" });
	h.emit("agent_settled", {});
	h.clock.now += RECAP_IDLE_MS;
	h.emit("input", { text: "after shutdown", source: "interactive" });
	assert.equal(h.notices.length, 3);
	h.emit("session_start", { reason: "startup" });
	assert.equal(h.notices.length, 3);
	assert.equal(h.appendCalls(), 0);
});
