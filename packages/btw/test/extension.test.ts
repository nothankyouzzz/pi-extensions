import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	createEventBus, initTheme, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import btw from "../src/index.ts";

initTheme("dark");
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(mode = "tui") {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "parent", timestamp: 1 });
	let command!: RegisteredCommand, shutdown!: () => void, window!: Component;
	const drafts: string[] = [], notices: string[] = [], calls: string[] = [];
	let draft = "";
	let tree = () => {}, start = () => {};
	const pi = {
		events: createEventBus(),
		on(name: string, handler: () => void) { if (name === "session_shutdown") shutdown = handler;
			if (name === "session_tree") tree = handler;
			if (name === "session_start") start = handler; },
		registerCommand(name: string, c: RegisteredCommand) { assert.equal(name, "btw"); command = c; },
	} as unknown as ExtensionAPI;
	btw(pi);
	const ctx = {
		mode, sessionManager, hasUI: true,
		model: { provider: "local", id: "fixture", contextWindow: 12_000 },
		modelRegistry: {
			getRegisteredNativeProvider: () => undefined,
			streamSimple(_: unknown, context: unknown) {
				calls.push(JSON.stringify(context));
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: {
					role: "assistant", api: "fixture", provider: "local", model: "fixture", stopReason: "stop", timestamp: 123,
					content: [{ type: "text", text: "A **reply**" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
						totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				} });
				return stream;
			},
		},
		ui: {
			custom(factory: (...params: unknown[]) => Component) {
				return new Promise(resolve => {
					window = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, getKeybindings(), resolve);
				});
			},
			notify(text: string) { notices.push(text); },
			input: async () => "input from RPC",
			getEditorText: () => draft,
			setEditorText(text: string) { drafts.push(text); },
		},
	} as unknown as ExtensionCommandContext;
	return {
		notices, drafts, calls, sessionManager, shutdown, tree,
		start: () => start(),
		run: (args: string) => command.handler(args, ctx),
		key: (key: string) => window.handleInput!(key),
		draft: (text: string) => { draft = text; },
		draw: () => window.render(90).map(stripTerminalSequences).join("\n"),
	};
}

test("only explicit insertion appends to the live draft, without sending or changing the session", async () => {
	const h = harness();
	const before = JSON.stringify(h.sessionManager.getEntries());
	const opened = h.run("why?");
	await flush();
	assert.match(h.draw(), /A reply/);
	assert.match(h.calls[0], /parent_conversation/);
	h.draft("pending changes");
	h.key("\x1b[13;5u");
	await opened;
	assert.deepEqual(h.drafts, ["pending changes\n\nA **reply**"]);
	const next = h.run("");
	assert.equal(h.calls.length, 1);
	h.key("\x1b");
	await next;
	assert.equal(h.drafts.length, 1);
	assert.equal(JSON.stringify(h.sessionManager.getEntries()), before);
	assert.deepEqual(h.notices, []);
});

test("a fresh window bypasses an unavailable checkpoint; shutdown closes without insertion", async () => {
	const h = harness();
	const sm = h.sessionManager;
	sm.appendCompaction("opaque", sm.getLeafId()!, 120, { nativeCompact: { provider: "local" } }, true);
	await h.run("side question");
	assert.match(h.notices[0], /provider extension/);
	assert.equal(h.calls.length, 0);
	const opened = h.run("--fresh isolated");
	await flush();
	assert.match(h.draw(), /Fresh · No parent context/);
	assert.doesNotMatch(h.calls[0], /opaque|parent_conversation|--fresh/);
	assert.match(h.calls[0], /isolated/);
	h.shutdown();
	await opened;
	assert.deepEqual(h.drafts, []);
});

test("an empty idle chat advertises Alt+M and no longer claims Alt+H", async () => {
	const h = harness();
	const opened = h.run("");
	assert.match(h.draw(), /Alt\+M hide/);
	h.key("\x1bh");
	await flush();
	assert.equal(h.notices.length, 0);
	h.key("\x1bm");
	await opened;
	assert.match(h.notices[0], /BTW hidden/);
	assert.equal(h.calls.length, 0);
});

test("hide and resume preserve side turns and the draft without a request, never across branches", async () => {
	const h = harness();
	const opened = h.run("why?");
	await flush();
	h.key("\x1b[200~next draft\x1b[201~");
	h.key("\x1bm");
	await opened;
	const second = h.run("");
	assert.match(h.draw(), /A reply/);
	assert.match(h.draw(), /next draft/);
	assert.equal(h.calls.length, 1);
	h.key("\r");
	await flush();
	assert.match(h.calls[1], /why\?.*reply.*next draft/);
	h.key("\x1b[109;3u");
	await second;
	h.tree();
	const third = h.run("");
	assert.doesNotMatch(h.draw(), /A reply|next draft/);
	h.key("\x1b");
	await third;
});

test("session start clears a hidden chat instead of resuming it", async () => {
	const h = harness();
	const opened = h.run("why?");
	await flush();
	h.key("\x1bm");
	await opened;
	h.start();
	const fresh = h.run("");
	assert.doesNotMatch(h.draw(), /A reply|why\?/);
	assert.match(h.draw(), /Questions and replies stay out/);
	h.key("\x1b");
	await fresh;
	assert.equal(h.calls.length, 1);
});

test("non-TUI mode asks once via RPC and returns the answer as a notification", async () => {
	const h = harness("rpc");
	await h.run("--fresh");
	assert.equal(h.calls.length, 1);
	assert.match(h.calls[0], /input from RPC/);
	assert.doesNotMatch(h.calls[0], /parent_conversation/);
	assert.deepEqual(h.notices, ["A **reply**"]);
	assert.deepEqual(h.drafts, []);
});
