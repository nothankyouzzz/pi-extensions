import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS,
	type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import plan from "../src/index.ts";
import { ALLOWED_TOOLS, PLAN_TOOLS } from "../src/policy.ts";
import type { ReviewScreen } from "../src/review.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));
const left = "\x1b[D", enter = "\r", esc = "\x1b";

function eventWithTools(selectedTools: string[], promptGuidelines: string[] = []) {
	return {
		type: "before_agent_start", messageType: "user", prompt: "prompt", systemPrompt: "",
		systemPromptOptions: {
			selectedTools: [...selectedTools], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
			promptGuidelines: [...promptGuidelines], appendSystemPrompt: "", sections: {},
			contextFiles: [], skills: [], cwd: "/tmp/work",
		},
	};
}

function harness(options: { mode?: "tui" | "rpc" | "json" | "print"; hasUI?: boolean; editor?: string; skipPlan?: boolean } = {}) {
	const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
	const commands = new Map<string, any>();
	const tools: any[] = [];
	const activities: any[] = [];
	const notices: { text: string; level?: string }[] = [];
	const statusCalls: [string, string | undefined][] = [];
	const statuses = new Map<string, string>();
	let editor = options.editor ?? "";
	const editorSets: string[] = [];
	let screen: ReviewScreen | undefined;
	let sent = 0;
	let activeToolWrites = 0;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const terminal = { rows: 24, columns: 80 };
	const tui = { terminal, requestRender() {} } as unknown as TUI;

	const pi = {
		events: { emit(channel: string, data: unknown) { if (channel === "pi.activity.v1") activities.push(data); } },
		on(name: string, handler: (event: any, ctx: any) => any) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerTool(tool: any) { tools.push(tool); },
		setActiveTools() { activeToolWrites++; throw new Error("setActiveTools must not be called"); },
		getActiveTools() { return []; },
		getAllTools() { return tools.map(tool => ({ name: tool.name })); },
		sendUserMessage() { sent++; throw new Error("must not auto send"); },
		sendMessage() { sent++; throw new Error("must not auto send"); },
	} as unknown as ExtensionAPI;
	if (!options.skipPlan) {
		const keysToClear = ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"] as const;
		const saved = keysToClear.map(key => process.env[key]);
		for (const key of keysToClear) delete process.env[key];
		try { plan(pi); } finally {
			keysToClear.forEach((key, index) => {
				if (saved[index] === undefined) delete process.env[key];
				else process.env[key] = saved[index];
			});
		}
	}

	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		cwd: "/tmp/work",
		signal: undefined,
		ui: {
			notify(text: string, level?: string) { notices.push({ text, level }); },
			setStatus(key: string, value: string | undefined) {
				statusCalls.push([key, value]);
				if (value === undefined) statuses.delete(key);
				else statuses.set(key, value);
			},
			getEditorText() { return editor; },
			setEditorText(text: string) { editor = text; editorSets.push(text); },
			custom(factory: (...args: any[]) => any, customOptions: any) {
				assert.equal(customOptions.overlay, true);
				return new Promise(resolve => {
					const built = factory(tui, theme, keys, (value: any) => {
						built?.dispose?.();
						resolve(value);
					});
					screen = built;
					built.focused = true;
				});
			},
			select() { throw new Error("select must not be used"); },
			confirm() { throw new Error("confirm must not be used"); },
		},
	} as unknown as ExtensionContext;

	async function emit(name: string, event: any) {
		const results: any[] = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	}

	return {
		pi, ctx, commands, tools, activities, notices, statusCalls, statuses, editorSets,
		get screen() { return screen; },
		get editor() { return editor; },
		get sent() { return sent; },
		get activeToolWrites() { return activeToolWrites; },
		emit,
		tool(name: string) { return tools.find(tool => tool.name === name); },
		async command(args: string) {
			const command = commands.get("plan");
			assert.ok(command);
			await command.handler(args, ctx);
		},
		status(key: string) { return statuses.get(key); },
		async toolCall(name: string) {
			const results = await emit("tool_call", { type: "tool_call", toolCallId: "call-1", toolName: name, input: {} });
			return results.find(Boolean);
		},
		async execute(planText: string, signal?: AbortSignal) {
			const tool = tools.find(item => item.name === "present_plan");
			assert.ok(tool);
			return tool.execute("call-1", { plan: planText }, signal, undefined, ctx as unknown as ExtensionToolContext);
		},
		press(...data: string[]) { for (const input of data) screen?.handleInput?.(input); },
		render(width: number, height = 24) {
			terminal.rows = height;
			return screen?.render(width) ?? [];
		},
		wheel(delta: number, width: number, height = 24) {
			const event: TuiMouseEvent = {
				type: "wheel", button: "none", x: 1, y: 1, screenX: 1, screenY: 1,
				width, height, shift: false, alt: false, ctrl: false, wheelDelta: delta,
			};
			return screen?.handleMouse?.(event);
		},
	};
}

test("plan mode exposes only the read-only allow-list and blocks every other tool call", async () => {
	const h = harness();
	await h.command("on");
	assert.equal(h.status("statusline:plan"), "plan");
	assert.deepEqual(h.activities.at(-1), { source: "plan", id: "current", state: "running", label: "Plan mode", detail: "Read-only" });

	const selected = [
		"read", "ls", "find", "grep", "ask_question",
		"context_search", "context_read", "context_stats", "context_compact", "task_write",
		"task_list", "change_summary",
		"bash", "write", "edit", "powershell", "codemode", "tool_search",
		"mcp__server__write", "invoke_subagent", "post_message", "custom_tool",
	];
	const event = eventWithTools(selected, ["keep me"]);
	await h.emit("before_agent_start", event);
	const modelTools = event.systemPromptOptions.selectedTools;
	assert.deepEqual(modelTools, [
		"read", "ls", "find", "grep", "ask_question",
		"context_search", "context_read", "context_stats",
		"task_list", "change_summary", "present_plan",
	]);
	assert.ok(modelTools.every(name => ALLOWED_TOOLS.has(name)));
	for (const blocked of ["bash", "write", "edit", "powershell", "codemode", "tool_search", "mcp__server__write", "invoke_subagent", "post_message", "custom_tool", "unknown_tool"]) {
		assert.equal(modelTools.includes(blocked), false);
	}
	assert.equal(event.systemPromptOptions.promptGuidelines.length, 2);
	assert.equal(event.systemPromptOptions.promptGuidelines[0], "keep me");
	assert.match(event.systemPromptOptions.promptGuidelines[1], /Plan mode is active \(read-only\)/);
	await h.emit("before_agent_start", event);
	assert.equal(event.systemPromptOptions.promptGuidelines.length, 2);

	for (const allowed of PLAN_TOOLS) assert.equal(await h.toolCall(allowed), undefined, allowed);
	for (const blocked of [
		"bash", "write", "edit", "powershell", "codemode", "tool_search",
		"mcp__server__write", "invoke_subagent", "post_message", "manage_subagents",
		"custom_tool", "unknown_tool",
	]) {
		const verdict = await h.toolCall(blocked);
		assert.equal(verdict.block, true, blocked);
		assert.match(verdict.reason, /Plan mode is read-only/);
		assert.match(verdict.reason, /present_plan/);
		assert.match(verdict.reason, /\/plan off/);
	}

	await h.command("off");
	assert.equal(h.status("statusline:plan"), undefined);
	assert.deepEqual(h.activities.at(-1), { source: "plan", id: "current", state: "removed", label: "Plan mode" });
	// The current run stays read-only even when the user ends planning mid-turn.
	assert.equal((await h.toolCall("bash")).block, true);
	await h.emit("agent_settled", { aborted: false });
	const unrestricted = eventWithTools(selected);
	await h.emit("before_agent_start", unrestricted);
	assert.deepEqual(unrestricted.systemPromptOptions.selectedTools, selected);
	assert.deepEqual(unrestricted.systemPromptOptions.promptGuidelines, []);
	for (const name of ["bash", "write", "custom_tool", "mcp__server__write"]) {
		assert.equal(await h.toolCall(name), undefined, name);
	}
	assert.equal(h.activeToolWrites, 0);
});

test("plan approval needs a deliberate Approve; Revise and Cancel keep read-only mode", async () => {
	const h = harness();
	const outside = await h.execute("# Plan before on");
	assert.equal(outside.isError, true);
	assert.equal(outside.details.status, "invalid");
	assert.equal(h.tool("present_plan").defaultActive, false);

	await h.command("on");
	assert.equal(await h.toolCall("present_plan"), undefined);
	const empty = await h.execute("  \n ");
	assert.equal(empty.isError, true);
	assert.equal(empty.details.status, "invalid");
	assert.equal((await h.toolCall("write"))?.block, true);

	const cancelPending = h.execute("# Proposed plan\n\n- Read files 中文\n- Keep it read-only");
	await flush();
	assert.match(h.render(60, 24).map(stripTerminalSequences).join("\n"), /Proposed plan/);
	assert.match(h.render(60, 24).map(stripTerminalSequences).join("\n"), /\[Cancel\]/);
	h.press(enter);
	const cancelled = await cancelPending;
	assert.equal(cancelled.details.status, "cancelled");
	assert.equal(cancelled.isError, undefined);
	assert.equal((await h.toolCall("write"))?.block, true);

	const revisePending = h.execute("# Second plan");
	await flush();
	h.press(left, enter);
	const revised = await revisePending;
	assert.equal(revised.details.status, "revise");
	assert.equal((await h.toolCall("edit"))?.block, true);

	const approvePending = h.execute("# Approved plan");
	await flush();
	h.press(left, left);
	assert.match(h.render(60, 24).map(stripTerminalSequences).join("\n"), /\[Approve\]/);
	h.press(enter);
	const approved = await approvePending;
	assert.equal(approved.details.status, "approved");
	assert.match(approved.content[0].text, /next user message/);

	assert.deepEqual(h.activities.map(item => item.state), ["running", "waiting", "running", "waiting", "running", "waiting", "done"]);
	assert.equal(h.activities.at(-1).label, "Plan approved");
	assert.doesNotMatch(JSON.stringify(h.activities), /Proposed plan|Approved plan|Second plan/);
	assert.equal(h.status("statusline:plan"), undefined);
	assert.equal(await h.toolCall("write"), undefined);
	assert.equal(await h.toolCall("custom_tool"), undefined);
	const event = eventWithTools(["read", "bash", "write"]);
	await h.emit("before_agent_start", event);
	assert.deepEqual(event.systemPromptOptions.selectedTools, ["read", "bash", "write"]);
	const again = await h.execute("# Another plan");
	assert.equal(again.isError, true);
	assert.equal(again.details.status, "invalid");
});

test("cancelled or aborted review stays in plan mode and removes abort listeners", async () => {
	const h = harness();
	await h.command("on");
	const escaped = h.execute("# Escape me");
	await flush();
	h.press(esc);
	assert.equal((await escaped).details.status, "cancelled");
	assert.equal((await h.toolCall("bash"))?.block, true);

	const controller = new AbortController();
	const pending = h.execute("# Abort me", controller.signal);
	await flush();
	assert.match(h.render(60).join("\n"), /Abort me/, "abort an open review, not a skipped one");
	controller.abort();
	const result = await pending;
	assert.equal(result.details.status, "cancelled");
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	assert.equal((await h.toolCall("bash"))?.block, true);
	assert.deepEqual(h.activities.map(item => item.state), ["running", "waiting", "running", "waiting", "running"]);

	const already = new AbortController();
	already.abort();
	const skipped = await h.execute("# Never shown", already.signal);
	assert.equal(skipped.details.status, "cancelled");
	assert.equal((await h.toolCall("bash"))?.block, true);
});

test("session reset or /plan off during an open review invalidates it and never approves a later plan session", async () => {
	const h = harness();
	await h.command("on");
	const old = h.execute("# Old branch plan");
	await flush();
	h.press(left, left); // Arm Approve without confirming.
	await h.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: "leaf" });
	const stale = await old;
	assert.equal(stale.isError, true);
	assert.equal(stale.details.status, "stale");
	assert.match(stale.content[0].text, /No approval was applied/);
	assert.equal(await h.toolCall("bash"), undefined);
	assert.equal(h.status("statusline:plan"), undefined);
	assert.deepEqual(h.activities.map(item => item.state), ["running", "waiting", "removed"]);

	await h.command("on");
	const before = h.activities.length;
	h.press(enter); // The old screen is closed and must not touch the new plan session.
	await flush();
	assert.equal((await h.toolCall("bash"))?.block, true);
	assert.equal(h.status("statusline:plan"), "plan");
	assert.equal(h.activities.length, before);
	assert.deepEqual(h.activities.at(-1), { source: "plan", id: "current", state: "running", label: "Plan mode", detail: "Read-only" });

	const offPending = h.execute("# Interrupted by off");
	await flush();
	h.press(left, left);
	await h.command("off");
	const offStale = await offPending;
	assert.equal(offStale.isError, true);
	assert.equal(offStale.details.status, "stale");
	assert.equal(await h.toolCall("bash"), undefined);
	assert.ok(!h.activities.some(item => item.state === "done"));

	await h.command("on");
	const beforeLifecycle = h.activities.length;
	const lifecyclePending = h.execute("# Interrupted by session start");
	await flush();
	await h.emit("session_start", { type: "session_start", reason: "new" });
	const lifecycleStale = await lifecyclePending;
	assert.equal(lifecycleStale.isError, true);
	assert.equal(lifecycleStale.details.status, "stale");
	await h.command("on");
	assert.equal((await h.toolCall("bash"))?.block, true);
	assert.equal(h.status("statusline:plan"), "plan");
	assert.equal(h.activities.length, beforeLifecycle + 3); // waiting, removed, then new running
	assert.ok(!h.activities.some(item => item.state === "done"));
});

test("an approval delivered in the same tick as off/on cannot release the replacement plan", async () => {
	const h = harness();
	await h.command("on");
	const pending = h.execute("previous review");
	h.press(left, left, enter);
	const off = h.command("off");
	const on = h.command("on");
	await Promise.all([off, on]);
	assert.equal((await pending).details.status, "stale");
	assert.ok((await h.toolCall("write"))?.block);
	assert.equal(h.status("statusline:plan"), "plan");
});

test("plan review refuses non-interactive hosts without approving or leaving plan mode", async () => {
	for (const options of [{ mode: "print" as const, hasUI: false }, { mode: "json" as const, hasUI: false }]) {
		const h = harness(options);
		await h.command("on");
		assert.equal(h.screen, undefined);
		const result = await h.execute("# Plan");
		assert.equal(result.isError, true);
		assert.equal(result.details.status, "unavailable");
		assert.match(result.content[0].text, /interactive Pi TUI/);
		assert.equal((await h.toolCall("bash"))?.block, true);
		await h.command("off");
		assert.equal(await h.toolCall("bash"), undefined);
	}
});

test("/plan <task> enables read-only mode without replacing an RPC client's unseen draft", async () => {
	const h = harness({ mode: "rpc", hasUI: true });
	await h.command("Review the change");
	assert.deepEqual(h.editorSets, []);
	assert.equal(h.sent, 0);
	assert.ok((await h.toolCall("write"))?.block);
	assert.match(h.notices.at(-1)!.text, /not.*editor/i);
});

test("/plan <task> prefills the editor without sending and preserves a draft", async () => {
	const h = harness({ editor: "Existing 中文 draft" });
	const command = h.commands.get("plan");
	assert.ok(command);
	assert.deepEqual(command.getArgumentCompletions("o").map((item: any) => item.value), ["on", "off"]);
	assert.equal(command.getArgumentCompletions("on"), null);
	assert.equal(command.getArgumentCompletions("off"), null);
	assert.equal(command.getArgumentCompletions("x"), null);
	assert.equal(command.getArgumentCompletions("on task"), null);

	await h.command("Refactor auth 中文");
	assert.equal(h.editor, "Existing 中文 draft\n\nRefactor auth 中文");
	assert.equal(h.editorSets.at(-1), "Existing 中文 draft\n\nRefactor auth 中文");
	assert.equal(h.sent, 0);
	assert.equal(h.status("statusline:plan"), "plan");
	assert.equal(h.activities.at(-1).state, "running");
	assert.equal(h.notices.at(-1)?.text, "Plan mode on — task placed in the editor. Submit when ready.");
	const event = eventWithTools(["read", "bash", "write"]);
	await h.emit("before_agent_start", event);
	assert.deepEqual(event.systemPromptOptions.selectedTools, ["read", "present_plan"]);
	assert.equal((await h.toolCall("bash"))?.block, true);

	const fresh = harness();
	await fresh.command("fix bug");
	assert.equal(fresh.editor, "fix bug");
	assert.equal(fresh.sent, 0);

	await fresh.command("on");
	assert.equal(fresh.notices.at(-1)?.text, "Plan mode is already on — read-only tools only.");
	await fresh.command("off");
	assert.equal(fresh.notices.at(-1)?.text, "Plan mode off — full tools return on the next message.");
	await fresh.command("off");
	assert.equal(fresh.notices.at(-1)?.text, "Plan mode is already off.");
});

test("branch navigation, session start and shutdown reset plan mode and clear indicators", async () => {
	const h = harness();
	await h.command("on");
	assert.equal(h.status("statusline:plan"), "plan");
	await h.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: "leaf" });
	assert.equal(h.status("statusline:plan"), undefined);
	assert.deepEqual(h.activities.at(-1), { source: "plan", id: "current", state: "removed", label: "Plan mode" });
	assert.equal(await h.toolCall("bash"), undefined);

	const beforeInactiveTree = h.activities.length;
	await h.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null });
	assert.equal(h.activities.length, beforeInactiveTree);

	await h.command("on");
	await h.emit("session_start", { type: "session_start", reason: "new" });
	assert.equal(h.activities.at(-1).state, "removed");
	assert.equal(h.status("statusline:plan"), undefined);
	assert.equal(await h.toolCall("bash"), undefined);

	const beforeResume = h.activities.length;
	await h.emit("session_start", { type: "session_start", reason: "resume" });
	assert.equal(h.activities.length, beforeResume);

	await h.command("on");
	await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	assert.equal(h.activities.at(-1).state, "removed");
	assert.equal(h.status("statusline:plan"), undefined);
	assert.equal(await h.toolCall("bash"), undefined);

	const event = eventWithTools(["read", "bash"]);
	await h.emit("before_agent_start", event);
	assert.deepEqual(event.systemPromptOptions.selectedTools, ["read", "bash"]);
	assert.deepEqual(event.systemPromptOptions.promptGuidelines, []);
});

test("worker sessions do not register the plan extension", () => {
	const keys = ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"] as const;
	const saved = keys.map(key => process.env[key]);
	try {
		for (const [key, value] of [["PI_AGENT_ROLE", "worker"], ["PI_SUBAGENT_ID", "child"], ["PI_SWARM_MEMBER", "member"]] as const) {
			for (const name of keys) delete process.env[name];
			const registered: string[] = [];
			const pi = {
				events: { emit() {} },
				on(name: string) { registered.push("on:" + name); return () => {}; },
				registerCommand(name: string) { registered.push("cmd:" + name); },
				registerTool(tool: any) { registered.push("tool:" + tool.name); },
			} as unknown as ExtensionAPI;
			process.env[key] = value;
			plan(pi);
			assert.deepEqual(registered, [], key);
		}
	} finally {
		keys.forEach((key, index) => {
			if (saved[index] === undefined) delete process.env[key];
			else process.env[key] = saved[index];
		});
	}
});

test("present_plan tool rows stay compact and stable across widths", async () => {
	const h = harness();
	await h.command("on");
	const tool = h.tool("present_plan");
	const call = tool.renderCall({ plan: "# 计划 🐈\nsecond line with details" }, theme, {});
	const collapsed = tool.renderResult(
		{ content: [{ type: "text", text: "Plan approved. Plan mode is off; full tools return on the next user message." }], details: { status: "approved" } },
		{ expanded: false, isPartial: false }, theme, {},
	);
	const expanded = tool.renderResult(
		{ content: [{ type: "text", text: "第一行 中文 🐈\n" + "很长的内容".repeat(30) }], details: { status: "cancelled" } },
		{ expanded: true, isPartial: false }, theme, {},
	);
	for (const width of [0, 1, 2, 5, 10, 20, 80]) {
		assertFits(call.render(width), width, 1);
		assertFits(collapsed.render(width), width, 1);
		assertFits(expanded.render(width), width);
	}
	assert.match(call.render(80).join(""), /present_plan/);
	assert.match(expanded.render(80).join("\n"), /中文/);
});
