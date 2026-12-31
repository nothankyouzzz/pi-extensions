import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { offerHistory } from "@nothankyouzzz/pi-contracts/history";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { registerInspector as context } from "../src/index.ts";
import { inspect } from "../src/inspect.ts";
import { createPanel } from "../src/panel.ts";
import { fixture, tool } from "./fixture.ts";

const user = (content: string) => ({ role: "user" as const, timestamp: 0, content });
const assistant = (content: AssistantMessage["content"], timestamp = 1, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
	role: "assistant", timestamp, api: "anthropic-messages", model: "local/test", provider: "fixture",
	stopReason, usage: {
		input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}, content,
});
const toolCall = { type: "toolCall" as const, id: "call-1", name: "read", arguments: {} };

test("projection entry ids map every visible duplicate exactly and mark nonvisible sources unavailable", t => {
	const { pi, ctx, session } = fixture(t);
	pi.getAllTools = () => [tool("read", "tool description")];
	pi.getActiveTools = () => ["read"];
	ctx.getSystemPrompt = () => "system prompt";
	const first = session.appendMessage(user("same visible text"));
	const second = session.appendMessage(user("same visible text"));
	const reply = session.appendMessage(assistant([{ type: "text", text: "visible reply" }], 1));
	const hidden = session.appendMessage(assistant([toolCall], 2));
	const result = session.appendMessage({
		role: "toolResult", timestamp: 3, toolName: "read", toolCallId: "call-1", isError: false,
		content: [{ type: "text", text: "private tool output" }],
	});
	const custom = session.appendCustomMessageEntry("ext", "private custom message", false);
	const s = inspect(pi, ctx);
	const item = (label: string) => s.heaviest.find(row => row.label === label);
	assert.equal(item("#1 User")?.source.entryId, first);
	assert.equal(item("#2 User")?.source.entryId, second);
	assert.notEqual(item("#1 User")?.source.entryId, item("#2 User")?.source.entryId);
	assert.equal(item("#3 Assistant")?.source.entryId, reply);
	assert.match(item("#4 Assistant · 1 call")?.source.unavailable ?? "", /no visible text in History/);
	assert.match(item("#5 Tool result · read")?.source.unavailable ?? "", /tool result/);
	assert.match(item("#6 Extension")?.source.unavailable ?? "", /extension message/);
	assert.match(item("System prompt")?.source.unavailable ?? "", /estimate/);
	assert.match(item("Definition · read")?.source.unavailable ?? "", /estimate/);
	assert.ok([first, second, reply, hidden, result, custom].every(id => typeof id === "string"));
	assert.doesNotMatch(JSON.stringify(s), /same visible text|visible reply|private tool output|private custom message/);
});

test("context edits keep the original entry id and compaction summaries stay unavailable", t => {
	const { pi, ctx, session } = fixture(t);
	const retained = session.appendMessage(user("retained original text"));
	const edited = session.appendMessage(user("before edit visible text"));
	session.appendContextEdit(edited, { content: "replacement text" });
	session.appendCompaction("private summary text", retained, 1_000);
	const s = inspect(pi, ctx);
	assert.ok(s.heaviest.some(row => row.source.entryId === retained));
	assert.ok(s.heaviest.some(row => row.source.entryId === edited));
	const summary = s.heaviest.find(row => row.label.includes("Compaction summary"));
	assert.ok(summary);
	assert.equal(summary.source.entryId, undefined);
	assert.match(summary.source.unavailable ?? "", /compaction summary/);
	assert.doesNotMatch(JSON.stringify(s), /private summary text|replacement text/);
});

test("Heaviest selection opens History only for visible messages and reports unavailable items", async t => {
	const { pi, ctx, session } = fixture(t);
	pi.getAllTools = () => [tool("read", "tool description")];
	pi.getActiveTools = () => ["read"];
	const visibleId = session.appendMessage(user("visible source message"));
	session.appendMessage({
		role: "toolResult", timestamp: 2, toolName: "read", toolCallId: "call-1", isError: false,
		content: [{ type: "text", text: "private result" }],
	});
	const customId = session.appendCustomMessageEntry("ext", "private custom", false);
	assert.ok(customId);
	const snapshot = inspect(pi, ctx);
	const calls: string[] = [];
	const notices: { text: string; level?: string }[] = [];
	const host = {
		theme, keys: getKeybindings(), height: () => 24, redraw() {},
		close() { calls.push("close"); }, async copy() {},
		openSource: async (id: string) => { calls.push("open:" + id); return true; },
		notify: (text: string, level?: "info" | "warning" | "error") => { notices.push({ text, level }); },
	};
	const open = (index: number, overrides: Partial<typeof host> = {}) => {
		const ui = createPanel(snapshot, "Heaviest", { ...host, ...overrides });
		for (let i = 0; i < index; i++) ui.handleInput!("j");
		return { ui, draw: (width = 90) => ui.render(width).map(stripTerminalSequences).join("\n") };
	};
	const visibleIndex = snapshot.heaviest.findIndex(row => row.source.entryId === visibleId);
	const { ui, draw } = open(visibleIndex);
	const top = draw();
	assert.match(top, /› #\d+ User/);
	assert.match(top, /Enter opens History/);
	ui.handleInput!("\r");
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(calls, ["close", "open:" + visibleId]);
	assert.equal(notices.length, 0);
	ui.handleInput!("q");
	assert.deepEqual(calls, ["close", "open:" + visibleId], "closed panel ignores further input");

	for (const reason of [/compaction summary|tool result/, /estimate|custom/, /extension message/]) {
		const index = snapshot.heaviest.findIndex(row => !row.source.entryId && reason.test(row.source.unavailable ?? ""));
		assert.ok(index >= 0, `expected an unavailable row matching ${reason}`);
		const unavailable = open(index);
		assert.match(unavailable.draw(), new RegExp("Unavailable · " + snapshot.heaviest[index].source.unavailable!.slice(0, 12)));
		unavailable.ui.handleInput!("\r");
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(calls, ["close", "open:" + visibleId]);
		const after = unavailable.draw();
		assert.ok(after.includes("Unavailable · " + snapshot.heaviest[index].source.unavailable));
	}
});

test("panel keeps Heaviest status readable at narrow widths and preserves Enter-to-close on other tabs", t => {
	const { pi, ctx, session } = fixture(t);
	session.appendMessage(user("visible source message"));
	const snapshot = inspect(pi, ctx);
	for (const width of [1, 3, 8, 12, 23, 34, 48, 64, 90]) {
		const host = {
			theme, keys: getKeybindings(), height: () => 21, redraw() {}, close() {}, async copy() {},
		};
		const ui = createPanel(snapshot, "Heaviest", host);
		assertFits(ui.render(width), width, 21);
		ui.handleInput!("\x1b[B");
		assertFits(ui.render(width), width, 21);
	}
	let closed = 0;
	const overview = createPanel(snapshot, "Overview", {
		theme, keys: getKeybindings(), height: () => 21, redraw() {}, close() { closed++; }, async copy() {},
	});
	overview.handleInput!("\r");
	assert.equal(closed, 1, "Enter still closes non-Heaviest tabs");
});

function eventBus() {
	const listeners = new Map<string, Set<(value: unknown) => void>>();
	const events = {
		on(channel: string, handler: (value: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(handler);
			listeners.set(channel, set);
			return () => { set.delete(handler); };
		},
		emit(channel: string, value: unknown) {
			for (const handler of listeners.get(channel) ?? []) handler(value);
		},
	};
	return { events };
}

test("Context closes before opening History at the exact entry id, and notifies when History is absent", async t => {
	const { pi, ctx: base, session } = fixture(t);
	const visibleId = session.appendMessage(user("visible message"));
	const snapshot = inspect(pi, base);
	assert.ok(snapshot.heaviest.some(row => row.source.entryId === visibleId));
	const { events } = eventBus();
	const opened: { id: string; afterClose: boolean }[] = [];
	let contextClosed = false;
	let component: Component | undefined;
	const notices: { text: string; level?: string }[] = [];
	const ctx = {
		...base, mode: "tui", hasUI: true,
		ui: {
			theme,
			notify(text: string, level?: string) { notices.push({ text, level }); },
			custom(factory: (...args: unknown[]) => Component) {
				return new Promise(resolve => {
					component = factory({ terminal: { rows: 28 }, requestRender() {} }, theme, getKeybindings(),
						(value?: unknown) => { contextClosed = true; resolve(value); });
				});
			},
		},
	} as unknown as ExtensionCommandContext;
	const piHost = {
		...pi, events,
		registerCommand(name: string, command: RegisteredCommand) { assert.equal(name, "context"); commands = command; },
	} as unknown as ExtensionAPI;
	let commands: RegisteredCommand | undefined;
	context(piHost);
	const piHostWithout = {
		...pi, events: eventBus().events,
		registerCommand(name: string, command: RegisteredCommand) { assert.equal(name, "context"); commands = command; },
	} as unknown as ExtensionAPI;
	offerHistory({ events } as unknown as Pick<ExtensionAPI, "events">, async (_ctx, id) => {
		opened.push({ id, afterClose: contextClosed });
	});
	const run = commands!.handler("heaviest", ctx);
	await Promise.resolve();
	assert.ok(component, "expected Context overlay");
	const target = snapshot.heaviest.findIndex(row => row.source.entryId === visibleId);
	for (let i = 0; i < target; i++) component!.handleInput!("j");
	component!.handleInput!("\r");
	await run;
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(opened, [{ id: visibleId, afterClose: true }]);
	assert.equal(notices.length, 0);

	// No History offer: Context still closes and the user gets a warning.
	contextClosed = false;
	component = undefined;
	context(piHostWithout);
	const runMissing = commands!.handler("heaviest", ctx);
	await Promise.resolve();
	const missingTarget = inspect(pi, base).heaviest.findIndex(row => row.source.entryId === visibleId);
	for (let i = 0; i < missingTarget; i++) component!.handleInput!("j");
	component!.handleInput!("\r");
	await runMissing;
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(contextClosed);
	assert.deepEqual(notices, [{ text: "History extension is not available.", level: "warning" }]);
});
