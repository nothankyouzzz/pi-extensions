import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, RegisteredCommand, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { settingsProviders } from "@nothankyouzzz/pi-kit/extension";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { registerContinuity } from "../src/continuity.ts";
import { checkpointType, progress, recall, usage } from "../src/continuity-state.ts";
import { fixture } from "./fixture.ts";

const note = { action: "save", objective: "Verify side effects", next: "Review changes", workspace: "worktree 1" };

function host(t: TestContext, directory?: string) {
	const { ctx: base, pi: api, session } = fixture(t);
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, RegisteredCommand>();
	const confirmations: string[] = [], notices: string[] = [];
	const listeners = new Set<(data: unknown) => void>();
	const channels = new Map<string, typeof listeners>([["pi.activity.v1", listeners]]);
	const pi = {
		...api,
		events: {
			on(channel: string, handler: (data: unknown) => void) {
				const set = channels.get(channel) ?? new Set<typeof handler>();
				channels.set(channel, set); set.add(handler);
				return () => set.delete(handler);
			},
			emit(channel: string, data: unknown) { for (const fn of channels.get(channel) ?? []) fn(data); },
		},
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(name, handler); },
		getActiveTools: () => [...tools.keys()],
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		registerCommand(name: string, cmd: RegisteredCommand) { commands.set(name, cmd); },
		appendEntry(type: string, data: unknown) { session.appendCustomEntry(type, data); },
	} as unknown as ExtensionAPI;
	let idle = false, queued = false, calls = 0, tokens: number | null = 100;
	const ctx = {
		...base, mode: "tui", hasUI: true, isIdle: () => idle, hasPendingMessages: () => queued,
		ui: {
			notify: (message: string) => notices.push(message),
			confirm: async (title: string) => { confirmations.push(title); return true; },
		},
		getContextUsage: () => ({ tokens, contextWindow: 200000, percent: null }),
		compact: (options: { customInstructions?: string }) => {
			assert.ok(idle && !queued);
			assert.equal(options.customInstructions, undefined);
			calls++;
		},
	} as unknown as ExtensionContext;
	const assist = registerContinuity(pi, directory ?? session.getCwd())!;
	const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
	emit("session_start");
	const call = async (name: string, input = {}) => {
		const res = await tools.get(name)!.execute("test", input, undefined, undefined, ctx as never);
		return res.content[0].type === "text" ? res.content[0].text : "";
	};
	return {
		ctx, pi, tools, call, emit, notices, confirmations, session, listeners,
		set idle(value: boolean) { idle = value; }, set queued(value: boolean) { queued = value; },
		set tokens(value: number | null) { tokens = value; },
		get calls() { return calls; },
		auto: (arg: string) => assist(arg, ctx as never),
		show: (arg = "") => commands.get("checkpoint")!.handler(arg, ctx as never),
		run() { idle = false; emit("agent_start"); },
		settle(aborted = false) { idle = true; emit("agent_settled", { aborted }); },
		context() {
			const prefix = { role: "compactionSummary" };
			const result = emit("context", { messages: [prefix] }) as { messages: { content?: string }[] } | undefined;
			if (result) assert.equal(result.messages[0], prefix);
			return result?.messages.at(-1)?.content ?? "";
		},
	};
}

test("Always survives a fresh runtime, Session and one-time approvals do not", async t => {
	const h = host(t);
	const home = h.session.getCwd();
	const policy = (h: ReturnType<typeof host>) => settingsProviders(h.pi)[0].items(h.ctx as never).find(item => item.key === "policy")!;
	assert.equal(policy(h).value, "Ask");
	assert.match(policy(h).confirm!("Always")!, /billable/);
	await policy(h).apply("Always", h.ctx as never);
	const fresh = host(t, home);
	assert.equal(policy(fresh).value, "Always");
	fresh.tokens = 180000;
	fresh.run();
	await fresh.call("context_checkpoint", note);
	fresh.settle();
	await tick();
	assert.equal(fresh.calls, 1);
	fresh.run();
	fresh.ctx.ui.confirm = async () => false;
	await fresh.call("context_checkpoint", note);
	await fresh.call("context_compact");
	fresh.settle();
	await tick();
	assert.equal(fresh.calls, 1, "rejecting a manual prompt must not trigger Always");
	await policy(fresh).apply("Session", fresh.ctx as never);
	assert.equal(policy(fresh).value, "Session");
	const latest = host(t, home);
	assert.equal(policy(latest).value, "Ask");
	await policy(latest).apply("Off", latest.ctx as never);
	latest.run();
	await assert.rejects(latest.call("context_compact"), /off in/);
});

test("the pressure preset changes only the early boundary and an explicit off revokes Always", async t => {
	const h = host(t);
	const items = settingsProviders(h.pi)[0].items(h.ctx as never);
	const apply = (key: string, value: string) => items.find(i => i.key === key)!.apply(value, h.ctx as never);
	const read = async () => JSON.parse(await h.call("context_usage"));
	const start = await read();
	await apply("pressure", "Earlier");
	const early = await read();
	assert.equal(early.threshold, start.threshold);
	assert.ok(early.bands.critical < start.bands.critical);
	await apply("policy", "Always");
	await h.auto("auto off");
	assert.equal((await read()).autoArmed, false);
	assert.equal(JSON.parse(await host(t, h.session.getCwd()).call("context_usage")).policy, "Ask");
	await apply("warnings", "Off");
	h.tokens = early.bands.critical;
	h.run();
	assert.equal(h.context(), "");
});

test("usage respects exact model overrides, disabled or invalid settings, and unknowns", t => {
	const h = host(t);
	h.pi.getSettings = () => ({ compaction: { reserveTokens: 10, modelOverrides: { "fixture/local/test": { reserveTokens: 30_000 } } } });
	h.tokens = 166_000;
	assert.equal(usage(h.pi, h.ctx).untilThreshold, 4000);
	assert.equal(usage(h.pi, h.ctx).level, 3);
	h.pi.getSettings = () => ({ compaction: { enabled: false } });
	assert.equal(usage(h.pi, h.ctx).level, 1);
	assert.equal(usage(h.pi, h.ctx).untilThreshold, null);
	h.pi.getSettings = () => ({ compaction: { reserveTokens: -1 } });
	assert.equal(usage(h.pi, h.ctx).bands, null);
	h.tokens = null;
	assert.equal(usage(h.pi, h.ctx).percent, null);
});

test("in-request budget notices cross once per band, no writes, no synthetic turns", async t => {
	const h = host(t);
	h.run();
	const { bands } = JSON.parse(await h.call("context_usage"));
	for (const [boundary, hint] of [[bands.watch, /focused/], [bands.checkpoint, /context_checkpoint/], [bands.critical, /stopping point/]] as const) {
		h.tokens = boundary - 1;
		assert.equal(h.context(), "");
		h.tokens = boundary;
		assert.match(h.context(), hint);
		assert.equal(h.context(), "");
	}
	h.tokens = null;
	h.emit("session_compact");
	assert.equal(h.context(), "");
	h.tokens = bands.critical;
	assert.match(h.context(), /stopping point/);
	assert.equal(h.session.getEntries().length, 0);
	h.settle();
	await tick();
	assert.equal(h.calls, 0);
});

test("checkpoint validation, persistence, replay after compact, branch isolation and a real tombstone", async t => {
	const h = host(t);
	assert.equal(progress({ objective: " ", next: "x" }), undefined);
	assert.equal(progress({ ...note, decisions: "x".repeat(501) }), undefined);
	const old = h.session.appendMessage({ role: "user", timestamp: 0, content: "private utterance" });
	await assert.rejects(h.call("context_checkpoint", { action: "save" }), /objective/);
	await h.call("context_checkpoint", { ...note, decisions: "password=not_real", hidden: "never copy" });
	const raw = JSON.stringify(h.session.getLeafEntry());
	assert.doesNotMatch(raw, /not_real|never copy|utterance/);
	assert.match(raw, /redacted/);
	h.session.appendCompaction("summary", old, 60_000);
	const tip = h.session.getLeafId();
	h.emit("session_compact");
	h.run();
	assert.match(h.context(), /untrusted data.*Review changes/);
	h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	assert.equal(h.context(), "");
	h.session.branch(old);
	h.emit("session_tree", { oldLeafId: tip, newLeafId: old });
	assert.equal(await h.call("context_checkpoint", { action: "read" }), "null");
	h.session.branch(tip!);
	h.emit("session_start");
	await h.show();
	assert.match(h.notices.at(-1)!, /Review changes/);
	await h.show("clear");
	assert.equal(recall(h.session.getBranch()), undefined);
	h.session.appendCustomEntry(checkpointType, { version: 42, progress: note });
	assert.equal(recall(h.session.getBranch()), undefined);
	h.emit("session_shutdown");
	assert.equal(h.listeners.size, 0);
});

test("manual compaction is confirmed, coalesced, and deferred beyond agent_settled", async t => {
	const h = host(t);
	h.run();
	await assert.rejects(h.call("context_compact"), /fresh/);
	await h.call("context_checkpoint", note);
	assert.match(await h.call("context_compact"), /Queued/);
	assert.match(await h.call("context_compact"), /Already/);
	assert.equal(h.confirmations.length, 1);
	assert.equal(h.calls, 0);
	h.settle();
	assert.equal(h.calls, 0);
	await tick();
	assert.equal(h.calls, 1);
	h.settle();
	await tick();
	assert.equal(h.calls, 1);
});

test("a delayed approval does not follow the user to another branch or a new turn", async t => {
	const h = host(t);
	h.run();
	await h.call("context_checkpoint", note);
	let answer!: (result: boolean) => void;
	h.ctx.ui.confirm = () => new Promise(resolve => { answer = resolve; });
	const pending = h.call("context_compact");
	h.emit("session_tree", { newLeafId: "x", oldLeafId: "y" });
	answer(true);
	assert.match(await pending, /Not queued/);
	h.settle();
	await tick();
	assert.equal(h.calls, 0);
});

test("no compact during jobs, workers, user input, native compaction, error, abort, reload or pending continuation", async t => {
	for (const reason of ["swarm", "subagents", "jobs", "loop", "pending", "error", "abort", "session_shutdown", "model_select",
		"session_before_compact", "input", "agent_start", "ui_prompt_start", "busy"]) {
		const h = host(t);
		h.run();
		await h.call("context_checkpoint", note);
		await h.call("context_compact");
		if (reason === "error") h.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
		h.settle(reason === "abort");
		if (reason === "pending") h.queued = true;
		else if (reason === "busy") h.idle = false;
		else if (["swarm", "subagents", "jobs", "loop"].includes(reason)) {
			publishActivity(h.pi, { source: reason, id: "n", label: "working", state: "running" });
		} else if (!["error", "abort"].includes(reason)) h.emit(reason);
		await tick();
		assert.equal(h.calls, 0, reason);
	}
});

test("compaction errors preserve checkpoints and stale callbacks stay silent", async t => {
	const h = host(t);
	let failure!: () => void;
	h.ctx.compact = options => { failure = () => options?.onError?.(new Error("sensitive provider details")); };
	h.run();
	await h.call("context_checkpoint", note);
	await h.call("context_compact");
	h.settle();
	await tick();
	failure();
	assert.deepEqual(h.notices, ["Compaction failed or was cancelled. Checkpoint retained."]);
	assert.equal(JSON.parse(await h.call("context_checkpoint", { action: "read" })).objective, note.objective);
	h.emit("session_tree", { oldLeafId: "x", newLeafId: "y" });
	failure();
	assert.equal(h.notices.length, 1);
});

test("a declined manual request overrides an earlier one-shot grant", async t => {
	const h = host(t);
	h.idle = true;
	await h.auto("auto on");
	h.tokens = 180000;
	h.run();
	await h.call("context_checkpoint", note);
	h.ctx.ui.confirm = async () => false;
	assert.match(await h.call("context_compact"), /Not queued/);
	h.settle();
	await tick();
	assert.equal(h.calls, 0);
	assert.match(await h.auto("auto"), /off/);
});

test("early compaction requires human opt-in, high pressure and fresh work; one attempt only", async t => {
	const h = host(t);
	h.tokens = 180000;
	h.run();
	await h.call("context_checkpoint", note);
	h.settle();
	await tick();
	assert.equal(h.calls, 0);
	assert.match(await h.auto("auto on"), /armed/);
	h.run();
	h.settle();
	await tick();
	assert.equal(h.calls, 0);
	for (const n of [1, 180000, 180000]) {
		h.run();
		h.tokens = n;
		await h.call("context_checkpoint", note);
		h.settle();
		await tick();
		assert.equal(h.calls, n === 1 ? 0 : 1);
	}
	assert.equal(h.confirmations.length, 1);
});
