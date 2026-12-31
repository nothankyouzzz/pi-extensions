import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, RegisteredCommand, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { offerWork, registerCompactionBlocker } from "@nothankyouzzz/pi-kit/extension";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import context from "../src/index.ts";
import { fixture } from "./fixture.ts";

function host(t: TestContext) {
	const { ctx: base, pi: api } = fixture(t);
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, RegisteredCommand>();
	const confirmations: string[] = [], notices: string[] = [], calls: (string | undefined)[] = [];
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
	} as unknown as ExtensionAPI;
	let idle = false, queued = false;
	const ctx = {
		...base, mode: "tui", hasUI: true, isIdle: () => idle, hasPendingMessages: () => queued,
		ui: {
			notify: (message: string) => notices.push(message),
			confirm: async (_title: string, detail: string) => { confirmations.push(detail); return true; },
		},
		getContextUsage() { throw new Error("Agent activity must not poll usage"); },
		compact: (options: { customInstructions?: string }) => {
			assert.ok(idle && !queued);
			calls.push(options.customInstructions);
		},
	} as unknown as ExtensionContext;
	context(pi);
	const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
	emit("session_start");
	const call = async (focus?: string) => {
		const res = await tools.get("context_compact")!.execute("test", focus === undefined ? {} : { focus }, undefined, undefined, ctx as never);
		return res.content[0].type === "text" ? res.content[0].text : "";
	};
	return {
		ctx, pi, tools, call, emit, notices, confirmations, calls, handlers, commands, listeners,
		set idle(value: boolean) { idle = value; }, set queued(value: boolean) { queued = value; },
		run() { idle = false; emit("agent_start"); },
		settle(aborted = false) { idle = true; emit("agent_settled", { aborted }); },
	};
}

test("only the inspector and manual compaction remain; ordinary runs do not read usage or inject messages", async t => {
	const h = host(t);
	assert.deepEqual([...h.tools.keys()], ["context_compact"]);
	assert.deepEqual([...h.commands.keys()], ["context"]);
	assert.equal(h.handlers.has("context"), false);
	assert.equal(h.commands.get("context")!.getArgumentCompletions!("auto"), null);
	h.run();
	h.settle();
	await tick();
	assert.deepEqual(h.confirmations, []);
	assert.deepEqual(h.calls, []);
	h.emit("session_shutdown");
	assert.equal(h.listeners.size, 0);
});

test("one approval binds the exact focus and waits for idle; empty focus preserves native compaction", async t => {
	for (const focus of [undefined, "  ", "  重点：架构决策\n未完成的验证  "]) {
		const h = host(t);
		h.run();
		assert.match(await h.call(focus), /Queued/);
		assert.match(await h.call("replacement"), /Already/);
		assert.equal(h.confirmations.length, 1);
		if (focus?.trim()) {
			assert.match(h.confirmations[0], /Text summary/);
			assert.ok(h.confirmations[0].includes(focus.trim()));
		} else assert.doesNotMatch(h.confirmations[0], /Focus/);
		h.settle();
		assert.deepEqual(h.calls, []);
		await tick();
		assert.deepEqual(h.calls, [focus?.trim() || undefined]);
		h.run();
		h.settle();
		await tick();
		assert.equal(h.calls.length, 1);
	}
});

test("no unattended, unsafe or declined request is queued", async t => {
	const h = host(t);
	await assert.rejects(h.call(), /interactive/);
	h.run();
	await assert.rejects(h.call("one\x1b[2Jtwo"), /plain text/);
	assert.equal(h.confirmations.length, 0);
	h.ctx.ui.confirm = async () => false;
	assert.match(await h.call("decisions"), /Not queued/);
	h.settle();
	await tick();
	assert.deepEqual(h.calls, []);
});

test("a delayed approval does not follow the user to another branch or a new turn", async t => {
	const h = host(t);
	h.run();
	let answer!: (result: boolean) => void;
	h.ctx.ui.confirm = () => new Promise(resolve => { answer = resolve; });
	const pending = h.call();
	h.emit("session_tree", { newLeafId: "x", oldLeafId: "y" });
	answer(true);
	assert.match(await pending, /Not queued/);
	h.settle();
	await tick();
	assert.equal(h.calls.length, 0);
});

test("idle compaction checks live owners even when activity was missed or stale", async t => {
	for (const busy of [true, false]) {
		const h = host(t);
		offerWork(h.pi, "jobs", () => busy);
		h.run();
		await h.call();
		h.settle();
		if (!busy) publishActivity(h.pi, { source: "jobs", id: "old", state: "running", label: "old" });
		await tick();
		assert.equal(h.calls.length, busy ? 0 : 1);
	}
});

test("unknown owners can block compaction without an Activity event; a broken check fails closed", async t => {
	for (const check of [() => true, () => { throw new Error("not ready"); }]) {
		const h = host(t);
		const off = registerCompactionBlocker(h.pi, "third-party", check);
		h.run();
		await h.call();
		h.settle();
		await tick();
		assert.equal(h.calls.length, 0);
		off?.();
		publishActivity(h.pi, { source: "goal", id: "checks", state: "waiting", label: "failed" });
		h.run();
		await h.call();
		h.settle();
		await tick();
		assert.equal(h.calls.length, 1);
	}
});

test("no compact during jobs, workers, user input, native compaction, error, abort, reload or pending continuation", async t => {
	for (const reason of ["swarm", "subagents", "jobs", "loop", "pending", "error", "abort", "session_shutdown", "model_select",
		"session_before_compact", "input", "agent_start", "ui_prompt_start", "busy"]) {
		const h = host(t);
		h.run();
		await h.call();
		if (reason === "error") h.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
		h.settle(reason === "abort");
		if (reason === "pending") h.queued = true;
		else if (reason === "busy") h.idle = false;
		else if (["swarm", "subagents", "jobs", "loop"].includes(reason)) {
			publishActivity(h.pi, { source: reason, id: "n", label: "working", state: "running" });
		} else if (!["error", "abort"].includes(reason)) h.emit(reason);
		await tick();
		assert.equal(h.calls.length, 0, reason);
	}
});

test("compaction errors omit provider details and stale callbacks stay silent", async t => {
	const h = host(t);
	let failure!: () => void;
	h.ctx.compact = options => { failure = () => options?.onError?.(new Error("sensitive provider details")); };
	h.run();
	await h.call();
	h.settle();
	await tick();
	failure();
	assert.deepEqual(h.notices, ["Compaction failed or was cancelled."]);
	h.emit("session_tree", { oldLeafId: "x", newLeafId: "y" });
	failure();
	assert.equal(h.notices.length, 1);
});
