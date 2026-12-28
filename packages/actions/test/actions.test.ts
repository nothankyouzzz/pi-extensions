import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createEventBus, SessionManager,
	type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { offerSideEditor } from "@nothankyouzzz/pi-contracts/side";
import { selectionPicker } from "@nothankyouzzz/pi-contracts/selection";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createActions } from "../src/index.ts";
import { createSelectionPicker } from "../src/picker.ts";
import {
	ASK_QUESTION, MAX_SELECTION_CHARS, appendSelection, askPrompt, indexMessages, parseCommand,
	quoteSelection, selectMessageLines, selectionFromSource, selectionFromText,
	type TextSelection, type VisibleMessage,
} from "../src/selection.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function seed(session: SessionManager) {
	const user = session.appendMessage({ role: "user", content: "First 中文 line\nsecond line", timestamp: 1 });
	const answer = session.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "hidden reasoning secret", signature: "sig" },
			{ type: "text", text: "Answer line one\n\nAnswer 中文 three" },
			{ type: "toolCall", id: "call", name: "bash", arguments: { command: "cat /secret" } },
		],
		api: "fixture", provider: "local", model: "fixture", stopReason: "stop", usage, timestamp: 2,
	} as never);
	session.appendMessage({
		role: "toolResult", toolCallId: "call", toolName: "bash",
		content: [{ type: "text", text: "tool result secret" }], isError: false, timestamp: 3,
	} as never);
	return { user, answer };
}

function withRole<T>(worker: boolean, fn: () => T): T {
	const saved = {
		role: process.env.PI_AGENT_ROLE,
		subagent: process.env.PI_SUBAGENT_ID,
		swarm: process.env.PI_SWARM_MEMBER,
	};
	if (worker) process.env.PI_AGENT_ROLE = "worker";
	else {
		delete process.env.PI_AGENT_ROLE;
		delete process.env.PI_SUBAGENT_ID;
		delete process.env.PI_SWARM_MEMBER;
	}
	try {
		return fn();
	} finally {
		for (const [key, value] of [["PI_AGENT_ROLE", saved.role], ["PI_SUBAGENT_ID", saved.subagent], ["PI_SWARM_MEMBER", saved.swarm]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

type Command = Omit<RegisteredCommand, "name" | "sourceInfo">;
type Shortcut = { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void };

interface HarnessOptions {
	worker?: boolean;
	mode?: "tui" | "rpc" | "print" | "json";
	seed?: boolean;
	rows?: number;
}

function harness(options: HarnessOptions = {}) {
	const session = SessionManager.inMemory("/tmp");
	const ids = options.seed === false ? undefined : seed(session);
	const keys = getKeybindings();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => void)[]>();
	const shortcuts = new Map<string, Shortcut>();
	let command: Command | undefined;
	let window: Component | undefined;
	let customCalls = 0, closed = 0;
	const notices: { text: string; level: string }[] = [];
	const drafts: string[] = [];
	const copied: string[] = [];
	const editorCalls: [string, string | undefined][] = [];
	const editorResults: (string | undefined)[] = [];
	const selectTitles: string[] = [];
	const selectOptions: string[][] = [];
	const selectResults: (string | undefined)[] = [];
	let draft = "", copyFails = false;
	const terminal = { rows: options.rows ?? 24 };
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		events: createEventBus(),
		registerCommand(name: string, value: Command) {
			if (name === "actions") command = value;
		},
		registerShortcut(key: string, value: Shortcut) { shortcuts.set(key, value); },
	} as unknown as ExtensionAPI;
	const ui = {
		custom(factory: (...args: unknown[]) => unknown) {
			customCalls++;
			return new Promise(resolve => {
				window = factory(
					{ terminal, requestRender() {} },
					theme,
					keys,
					(value: unknown) => { closed++; resolve(value); },
				) as Component;
			});
		},
		notify(text: string, level = "info") { notices.push({ text, level }); },
		getEditorText: () => draft,
		setEditorText(text: string) { drafts.push(text); draft = text; },
		editor(title: string, prefill?: string) { editorCalls.push([title, prefill]); return Promise.resolve(editorResults.shift()); },
		select(title: string, choices: string[]) {
			selectTitles.push(title);
			selectOptions.push(choices);
			return Promise.resolve(selectResults.shift());
		},
	};
	const mode = options.mode ?? "tui";
	const ctx = {
		mode, hasUI: mode === "tui" || mode === "rpc", sessionManager: session, ui, signal: undefined,
	} as unknown as ExtensionCommandContext;
	const shortcutCtx = {
		mode, hasUI: mode === "tui" || mode === "rpc", sessionManager: session, ui, signal: undefined,
	} as unknown as ExtensionContext;
	withRole(options.worker === true, () => createActions(pi, {
		copy: async text => {
			if (copyFails) throw new Error("clipboard unavailable");
			copied.push(text);
		},
	}));
	return {
		pi, session, ids, handlers, shortcuts, notices, drafts, copied, editorCalls, editorResults,
		selectTitles, selectOptions, selectResults, ctx, shortcutCtx,
		command: () => command,
		customCalls: () => customCalls,
		closed: () => closed,
		window: () => window,
		draft: (value: string) => { draft = value; },
		setCopyFailure: (value: boolean) => { copyFails = value; },
		run: (args = "") => {
			assert.ok(command, "/actions should be registered");
			return command.handler(args, ctx);
		},
		runShortcut: () => {
			const shortcut = shortcuts.get("alt+x");
			assert.ok(shortcut, "alt+x should be registered");
			return Promise.resolve(shortcut.handler(shortcutCtx));
		},
		key: (data: string) => {
			assert.ok(window, "overlay is not open");
			window.handleInput!(data);
		},
		draw: (width = 90) => {
			assert.ok(window, "overlay is not open");
			return window.render(width).map(stripTerminalSequences).join("\n");
		},
		emit: (event: string) => {
			for (const handler of handlers.get(event) ?? []) handler({}, ctx);
		},
	};
}

async function waitFor(predicate: () => boolean, label: string) {
	for (let i = 0; i < 400; i++) {
		if (predicate()) return;
		await new Promise(resolve => setTimeout(resolve, 2));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(res => { resolve = res; });
	return { promise, resolve };
}

function controls<T>(close: (value: T | undefined) => void, redraw = () => {}) {
	return { theme, keys: getKeybindings(), height: () => 20, redraw, close };
}

test("selection helpers keep only visible branch text and bound explicit input", () => {
	const session = SessionManager.inMemory("/tmp");
	seed(session);
	const messages = indexMessages(session.getBranch());
	assert.deepEqual(messages.map(message => message.role), ["user", "assistant"]);
	assert.equal(messages[0].text, "First 中文 line\nsecond line");
	assert.equal(messages[1].text, "Answer line one\n\nAnswer 中文 three");
	assert.doesNotMatch(messages[1].text, /hidden reasoning|\/secret/);
	assert.equal(messages[1].timestamp !== undefined, true);

	const partial = selectMessageLines(messages[1], 2, 2);
	assert.equal(partial.text, "Answer 中文 three");
	assert.equal(partial.startLine, 3);
	assert.equal(partial.endLine, 3);
	assert.equal(partial.totalLines, 3);
	assert.equal("role" in partial && partial.role, "assistant");
	const whole = selectMessageLines(messages[0], 0, 5);
	assert.equal(whole.text, messages[0].text);
	assert.equal(whole.startLine, undefined);

	const range = { text: "one\n\ntwo", role: "assistant", startLine: 2, endLine: 3, totalLines: 4 } as const;
	assert.equal(quoteSelection(range), "> **Assistant** · lines 2–3 of 4\n> one\n>\n> two");
	assert.equal(appendSelection("keep me", range), "keep me\n\n> **Assistant** · lines 2–3 of 4\n> one\n>\n> two");
	assert.equal(quoteSelection({ text: "hi" }), "> **Selected text**\n> hi");
	assert.equal(appendSelection("", { text: "hi" }), "> **Selected text**\n> hi");
	const single = selectMessageLines(messages[1], 1, 1);
	assert.equal(quoteSelection(single).split("\n")[0].includes("line 2 of 3"), true);

	assert.equal(selectionFromText(" \x1b[31mred\x1b[0m\t中文\u202e\nnext ")?.text, "red  中文\nnext");
	assert.equal(selectionFromText(" \n\t "), undefined);
	const long = selectionFromText("x".repeat(MAX_SELECTION_CHARS + 5));
	assert.equal(long?.text.length, MAX_SELECTION_CHARS);
	assert.equal(long?.truncated, true);
	assert.match(quoteSelection(long!), /truncated/);
	const clippedPair = selectionFromText("a".repeat(MAX_SELECTION_CHARS - 1) + "🐈");
	assert.equal(clippedPair?.text.length, MAX_SELECTION_CHARS - 1);
	assert.equal(/[\ud800-\udbff]$/.test(clippedPair?.text ?? ""), false);

	const huge = selectionFromText("z".repeat(MAX_SELECTION_CHARS + 100))!;
	const prompt = askPrompt(huge);
	assert.ok(prompt.endsWith("\n\n" + ASK_QUESTION));
	assert.ok(prompt.length <= 8000 + 1 + 2 + ASK_QUESTION.length);
	assert.match(prompt, /…\n\nExplain this selection\.$/);

	const source = selectionFromSource({ text: "\x1b[31mred\x1b[0m\nnext", label: "Diff · \x1b[1mfile.ts\nsecond" });
	assert.equal(source?.text, "red\nnext");
	assert.equal(source?.label, "Diff · file.ts second");
	assert.equal(selectionFromSource({ text: " \n\t ", label: "Diff" }), undefined);
	const bigSource = selectionFromSource({ text: "a".repeat(MAX_SELECTION_CHARS * 3), label: "x".repeat(200) });
	assert.equal(bigSource?.text.length, MAX_SELECTION_CHARS);
	assert.equal(bigSource?.truncated, true);
	assert.equal(bigSource?.label?.length, 120);

	assert.deepEqual(parseCommand(""), { kind: "picker" });
	assert.deepEqual(parseCommand(" quote hello world "), { kind: "action", action: "quote", text: "hello world " });
	assert.deepEqual(parseCommand("copy 多行\nline"), { kind: "action", action: "copy", text: "多行\nline" });
	assert.deepEqual(parseCommand("paste"), { kind: "paste", prefill: "" });
	assert.deepEqual(parseCommand("paste already"), { kind: "paste", prefill: "already" });
	assert.deepEqual(parseCommand("nope"), { kind: "usage" });
});

test("selection pickers fit narrow CJK terminals and select with native keys", () => {
	const messages: VisibleMessage[] = [
		{ id: "b", role: "assistant", text: "Answer 中文 line one\nsecond line", truncated: false },
		{ id: "a", role: "user", text: "Question 中文", truncated: false },
	];
	let picked: TextSelection | undefined;
	let closed = 0;
	const getPicked = (): TextSelection | undefined => picked;
	const picker = createSelectionPicker(messages, controls(value => { picked = value; closed++; }));
	for (const width of [100, 42, 24, 9, 3]) assertFits(picker.render(width), width);
	assert.deepEqual(picker.render(0), []);
	assert.match(stripTerminalSequences(picker.render(80).join("\n")), /中文/);
	picker.handleInput!("\x1b[B");
	picker.handleInput!("\r");
	assert.match(stripTerminalSequences(picker.render(80).join("\n")), /Actions · User · 1 line/);
	for (const width of [100, 42, 24, 9, 3]) assertFits(picker.render(width), width);
	picker.handleInput!("\x1b");
	assert.match(stripTerminalSequences(picker.render(80).join("\n")), /Pick a message/);
	picker.handleInput!("\x1b");
	assert.equal(picked, undefined);
	assert.equal(closed, 1);

	const message: VisibleMessage = { id: "b", role: "assistant", text: "line 1 中文\nline 2\nline 3 末尾", truncated: false };
	const lines = createSelectionPicker([message], controls(value => { picked = value; }));
	lines.handleInput!("\r");
	for (const width of [100, 42, 24, 9, 3]) assertFits(lines.render(width), width);
	lines.handleInput!("\x1b[B");
	lines.handleInput!(" ");
	lines.handleInput!("\x1b[B");
	assert.match(stripTerminalSequences(lines.render(80).join("\n")), /lines 2–3/);
	lines.handleInput!("\r");
	assert.equal(getPicked()?.text, "line 2\nline 3 末尾");
	assert.equal(getPicked()?.startLine, 2);
	assert.equal(getPicked()?.endLine, 3);
	assert.equal(getPicked()?.totalLines, 3);

	picked = undefined;
	const all = createSelectionPicker([message], controls(value => { picked = value; }));
	all.handleInput!("\r");
	all.handleInput!("a");
	all.handleInput!("\r");
	assert.equal(getPicked()?.text, message.text);
	assert.equal(getPicked()?.startLine, undefined);

	picked = undefined;
	const clear = createSelectionPicker([message], controls(value => { picked = value; }));
	clear.handleInput!("\r");
	clear.handleInput!("\x1b[B");
	clear.handleInput!(" ");
	clear.handleInput!("\x1b[B");
	clear.handleInput!(" ");
	clear.handleInput!("\r");
	assert.equal(getPicked()?.text, "line 3 末尾");
	assert.equal(getPicked()?.startLine, 3);

	let escaped: TextSelection | undefined = { text: "still picked" };
	const back = createSelectionPicker([message], controls(value => { escaped = value; }));
	back.handleInput!("\r");
	back.handleInput!("\x1b");
	assert.match(stripTerminalSequences(back.render(80).join("\n")), /Pick a message/);
	assert.equal(escaped?.text, "still picked");
	back.handleInput!("\x1b");
	assert.equal(escaped, undefined);
});

test("host registers /actions and alt+x without built-in conflicts; workers register nothing", async () => {
	const h = harness();
	assert.equal(h.command()?.description?.includes("/actions"), true);
	assert.deepEqual(h.shortcuts.get("alt+x")?.description?.includes("selected text"), true);
	for (const reserved of ["alt+a", "alt+c", "alt+i", "alt+s", "alt+v", "ctrl+shift+a"]) {
		assert.equal(h.shortcuts.has(reserved), false);
	}
	const completions = await h.command()?.getArgumentCompletions?.("");
	assert.deepEqual(completions?.map(item => item.value), ["quote", "copy", "ask", "paste"]);
	assert.deepEqual((await h.command()?.getArgumentCompletions?.("q"))?.map(item => item.value), ["quote"]);
	assert.equal(await h.command()?.getArgumentCompletions?.("quote hi"), null);
	assert.equal(h.handlers.get("session_tree")?.length, 1);
	assert.equal(h.handlers.get("session_shutdown")?.length, 1);

	const worker = harness({ worker: true });
	assert.equal(worker.command(), undefined);
	assert.deepEqual([...worker.shortcuts.keys()], []);
	assert.equal(worker.handlers.size, 0);
});

test("interactive picker quotes a scoped line range into the existing draft without sending", async () => {
	const h = harness();
	h.draft("keep me");
	h.selectResults.push("Quote into draft");
	const before = JSON.stringify(h.session.getEntries());
	const run = h.run("");
	await waitFor(() => h.customCalls() === 1, "message picker");
	h.key("\r");
	await waitFor(() => /Actions · Assistant · 3 lines/.test(h.draw()), "line picker");
	h.key("\x1b[B");
	h.key("\x1b[B");
	h.key("\r");
	await run;
	assert.equal(h.selectTitles.length, 1);
	assert.match(h.selectTitles[0], /Actions · Assistant · \d+ chars/);
	assert.equal(h.drafts.length, 1);
	assert.ok(h.drafts[0].startsWith("keep me\n\n> **Assistant**"));
	assert.match(h.drafts[0], /line 3 of 3/);
	assert.match(h.drafts[0], /> Answer 中文 three/);
	assert.doesNotMatch(h.drafts[0], /Answer line one/);
	assert.equal(JSON.stringify(h.session.getEntries()), before);
	assert.match(h.notices.at(-1)?.text ?? "", /Nothing was sent/);
});

test("escaping a line picker returns to messages and cancelling changes nothing", async () => {
	const h = harness();
	const run = h.run("");
	await waitFor(() => h.customCalls() === 1, "message picker");
	assert.match(h.draw(), /Actions · Pick a message/);
	assert.match(h.draw(), /Answer 中文 three/);
	assert.doesNotMatch(h.draw(), /hidden reasoning|\/secret/);
	h.key("\r");
	assert.match(h.draw(), /Actions · Assistant · 3 lines/);
	h.key("\x1b");
	assert.match(h.draw(), /Pick a message/);
	h.key("\x1b");
	await run;
	assert.equal(h.customCalls(), 1);
	assert.deepEqual(h.drafts, []);
	assert.equal(h.selectTitles.length, 0);
	assert.equal(h.notices.length, 0);
});

test("branch changes and shutdown close an open picker before it can apply anything", async () => {
	const h = harness();
	const run = h.run("");
	await waitFor(() => h.customCalls() === 1, "message picker");
	h.emit("session_tree");
	await run;
	assert.equal(h.closed(), 1);
	assert.deepEqual(h.drafts, []);
	assert.equal(h.selectTitles.length, 0);

	const empty = harness({ seed: false });
	await empty.run("");
	assert.equal(empty.customCalls(), 0);
	assert.match(empty.notices[0]?.text ?? "", /No visible user or assistant messages/);

	const closing = harness();
	const closingRun = closing.run("");
	await waitFor(() => closing.customCalls() === 1, "message picker");
	closing.emit("session_shutdown");
	await closingRun;
	assert.equal(closing.closed(), 1);
	assert.deepEqual(closing.drafts, []);
});

test("paste editor and nested select re-check branch generation before changing the draft", async () => {
	const editor = harness();
	editor.draft("keep me");
	editor.selectResults.push("Quote into draft");
	const pendingEditor = deferred<string | undefined>();
	(editor.ctx.ui as unknown as { editor: () => Promise<string | undefined> }).editor = () => pendingEditor.promise;
	const pasted = editor.run("paste");
	editor.emit("session_tree");
	pendingEditor.resolve("stale text");
	await pasted;
	assert.equal(editor.selectTitles.length, 0);
	assert.deepEqual(editor.drafts, []);

	const nested = harness();
	nested.draft("keep me");
	nested.editorResults.push("stale text");
	const pendingSelect = deferred<string | undefined>();
	let selects = 0;
	(nested.ctx.ui as unknown as { select: () => Promise<string | undefined> }).select = () => {
		selects++;
		return pendingSelect.promise;
	};
	const choosing = nested.run("paste");
	await waitFor(() => selects === 1, "action select");
	nested.emit("session_tree");
	pendingSelect.resolve("Quote into draft");
	await choosing;
	assert.deepEqual(nested.drafts, []);
});

test("a stale BTW fallback never appends the prompt after a branch change", async t => {
	const h = harness();
	h.draft("keep me");
	const pending = deferred<boolean>();
	let asked = 0;
	const stop = offerSideEditor(h.pi, async () => {
		asked++;
		return await pending.promise;
	});
	t.after(stop);
	const run = h.run("ask selected");
	await waitFor(() => asked === 1, "BTW offer");
	h.emit("session_tree");
	pending.resolve(false);
	await run;
	assert.deepEqual(h.drafts, []);
	assert.equal(h.notices.length, 0);
});

test("copy is explicit and ask prefills BTW or falls back to the draft, never sending", async t => {
	const h = harness();
	const offers: string[] = [];
	const stop = offerSideEditor(h.pi, async (_ctx, draft) => { offers.push(draft); return true; });
	t.after(stop);
	h.draft("keep me");
	const before = JSON.stringify(h.session.getEntries());

	await h.run("copy 中文 copy");
	assert.deepEqual(h.copied, ["中文 copy"]);
	assert.deepEqual(h.drafts, []);
	assert.match(h.notices.at(-1)?.text ?? "", /Copied 7 characters/);
	h.setCopyFailure(true);
	await h.run("copy again");
	assert.equal(h.notices.at(-1)?.level, "error");
	assert.equal(h.copied.length, 1);

	await h.run("ask line one\nline two");
	assert.equal(offers.length, 1);
	assert.equal(offers[0], "> **Selected text**\n> line one\n> line two\n\n" + ASK_QUESTION);
	assert.deepEqual(h.drafts, []);
	assert.equal(JSON.stringify(h.session.getEntries()), before);

	const fallback = harness();
	fallback.draft("existing");
	const decline = offerSideEditor(fallback.pi, async () => false);
	t.after(decline);
	await fallback.run("ask selected");
	assert.equal(fallback.drafts.length, 1);
	assert.equal(fallback.drafts[0], "existing\n\n> **Selected text**\n> selected\n\n" + ASK_QUESTION);
	assert.match(fallback.notices.at(-1)?.text ?? "", /appended to the draft\. Nothing was sent/);

	const silent = harness();
	await silent.run("ask no side editor");
	assert.equal(silent.drafts[0], "> **Selected text**\n> no side editor\n\n" + ASK_QUESTION);
});

test("/actions paste uses an opt-in editor; bare actions and bad usage stay explicit", async () => {
	const h = harness();
	h.draft("keep me");
	h.editorResults.push("typed 中文\nsecond");
	h.selectResults.push("Quote into draft");
	await h.run("paste");
	assert.deepEqual(h.editorCalls, [["Actions · Paste or type selected text", ""]]);
	assert.equal(h.selectTitles.length, 1);
	assert.equal(h.drafts[0], "keep me\n\n> **Selected text**\n> typed 中文\n> second");

	const canceled = harness();
	canceled.editorResults.push(undefined);
	await canceled.run("paste");
	assert.equal(canceled.selectTitles.length, 0);
	assert.deepEqual(canceled.drafts, []);

	const direct = harness();
	direct.draft("old");
	await direct.run("quote keep\n  indent");
	assert.equal(direct.drafts[0], "old\n\n> **Selected text**\n> keep\n>   indent");

	const viaEditor = harness();
	viaEditor.editorResults.push("from editor");
	viaEditor.selectResults.push("Ask in BTW");
	await viaEditor.run("paste");
	assert.deepEqual(viaEditor.editorCalls, [["Actions · Paste or type selected text", ""]]);
	assert.equal(viaEditor.drafts[0], "> **Selected text**\n> from editor\n\nExplain this selection.");

	const prefilled = harness();
	prefilled.editorResults.push("edited 中文");
	prefilled.selectResults.push("Copy selection");
	await prefilled.run("paste 原文\nline");
	assert.deepEqual(prefilled.editorCalls, [["Actions · Paste or type selected text", "原文\nline"]]);
	assert.deepEqual(prefilled.copied, ["edited 中文"]);
	assert.deepEqual(prefilled.drafts, []);

	const bad = harness();
	await bad.run("nonsense");
	assert.equal(bad.notices[0]?.level, "warning");
	assert.match(bad.notices[0]?.text ?? "", /Usage: \/actions/);
	await bad.run("quote");
	assert.match(bad.notices.at(-1)?.text ?? "", /Pass text to \/actions quote/);
	assert.equal(bad.editorCalls.length, 0);

	const blank = harness();
	blank.editorResults.push("   ");
	await blank.run("paste");
	assert.equal(blank.notices.at(-1)?.level, "warning");
	assert.match(blank.notices.at(-1)?.text ?? "", /No text selected/);
});

test("non-TUI modes refuse destructive draft overwrite and the picker", async t => {
	const rpc = harness({ mode: "rpc" });
	await rpc.run("");
	assert.equal(rpc.notices.at(-1)?.level, "warning");
	assert.match(rpc.notices.at(-1)?.text ?? "", /requires interactive TUI/);
	await rpc.run("quote hello");
	assert.match(rpc.notices.at(-1)?.text ?? "", /requires interactive TUI/);
	assert.deepEqual(rpc.drafts, []);
	await rpc.run("copy hello");
	assert.deepEqual(rpc.copied, ["hello"]);

	const print = harness({ mode: "print" });
	const spy = t.mock.method(process.stderr, "write", () => true);
	try {
		await print.run("quote hello");
	} finally {
		spy.mock.restore();
	}
	assert.deepEqual(print.drafts, []);
	assert.match(String(spy.mock.calls[0]?.arguments[0]), /requires interactive TUI/);
});

test("alt+x shortcut works with a plain ExtensionContext and prefills BTW", async t => {
	const h = harness();
	h.draft("existing");
	h.selectResults.push("Ask in BTW");
	const offers: string[] = [];
	const stop = offerSideEditor(h.pi, async (_ctx, draft) => { offers.push(draft); return true; });
	t.after(stop);
	const run = h.runShortcut();
	await waitFor(() => h.customCalls() === 1, "message picker");
	h.key("\r");
	assert.match(h.draw(), /Actions · Assistant · 3 lines/);
	h.key("\r");
	await run;
	assert.equal(offers.length, 1);
	assert.match(offers[0], /^> \*\*Assistant\*\*.*\n> Answer line one\n\nExplain this selection\.$/);
	assert.deepEqual(h.drafts, []);
	assert.equal(h.selectTitles.length, 1);
});

test("offered selection picker starts in line mode, labels the prompt and declines blank input", async t => {
	const h = harness();
	const picker = selectionPicker(h.pi);
	assert.ok(picker);
	await picker!(h.ctx, { text: " \x1b[2J\n\t ", label: "Diff · blank" });
	assert.equal(h.customCalls(), 0);
	assert.equal(h.notices.length, 0);

	h.draft("keep me");
	h.selectResults.push("Quote into draft");
	const run = picker!(h.ctx, { text: "diff line 1\n+ diff line 2\n+ 中文 line 3", label: "Diff · file.ts" });
	await waitFor(() => h.customCalls() === 1, "direct line picker");
	assert.match(h.draw(), /Actions · Diff · file\.ts · 3 lines/);
	assert.doesNotMatch(h.draw(), /Pick a message/);
	h.key("\x1b[B");
	h.key(" ");
	h.key("\x1b[B");
	h.key("\r");
	await run;
	assert.match(h.selectTitles[0], /^Actions · Diff · file\.ts · \d+ chars$/);
	assert.equal(h.drafts[0], "keep me\n\n> **Diff · file.ts** · lines 2–3 of 3\n> + diff line 2\n> + 中文 line 3");

	const asking = harness();
	asking.selectResults.push("Ask in BTW");
	const offers: string[] = [];
	const stop = offerSideEditor(asking.pi, async (_ctx, draft) => { offers.push(draft); return true; });
	t.after(stop);
	const askPicker = selectionPicker(asking.pi);
	assert.ok(askPicker);
	const askRun = askPicker!(asking.ctx, { text: "selected 中文 diff", label: "Diff · file.ts" });
	await waitFor(() => asking.customCalls() === 1, "direct line picker");
	asking.key("a");
	asking.key("\r");
	await askRun;
	assert.equal(offers.length, 1);
	assert.equal(offers[0], "> **Diff · file.ts**\n> selected 中文 diff\n\nExplain this selection.");
	assert.deepEqual(asking.drafts, []);
});

test("offered selection closes on Esc, clips huge patches safely and stays TUI-only", async () => {
	const h = harness();
	h.draft("keep me");
	const picker = selectionPicker(h.pi);
	assert.ok(picker);
	const run = picker!(h.ctx, { text: "line one\nline two", label: "Diff · file.ts" });
	await waitFor(() => h.customCalls() === 1, "direct line picker");
	h.key("\x1b");
	await run;
	assert.equal(h.closed(), 1);
	assert.deepEqual(h.drafts, []);
	assert.equal(h.selectTitles.length, 0);
	assert.equal(h.notices.length, 0);

	const huge = harness();
	huge.selectResults.push("Copy selection");
	const hugePicker = selectionPicker(huge.pi);
	assert.ok(hugePicker);
	const hugeRun = hugePicker!(huge.ctx, { text: "a".repeat(MAX_SELECTION_CHARS + 5000), label: "Diff · huge.patch" });
	await waitFor(() => huge.customCalls() === 1, "direct line picker");
	assert.match(huge.draw(), /Diff · huge\.patch/);
	assert.match(huge.draw(), /truncated/);
	huge.key("\r");
	await hugeRun;
	assert.equal(huge.copied[0]?.length, MAX_SELECTION_CHARS);
	assert.match(huge.notices.at(-1)?.text ?? "", /Copied 40000 characters \(truncated\)/);
	assert.deepEqual(huge.drafts, []);

	const rpc = harness({ mode: "rpc" });
	const rpcPicker = selectionPicker(rpc.pi);
	assert.ok(rpcPicker);
	await rpcPicker!(rpc.ctx, { text: "x", label: "Diff · x" });
	assert.equal(rpc.customCalls(), 0);
	assert.match(rpc.notices.at(-1)?.text ?? "", /requires interactive TUI/);
	await rpcPicker!(rpc.ctx, { text: " \n ", label: "Diff · blank" });
	assert.equal(rpc.notices.length, 1);
});

test("offered selection unregisters on shutdown and returns on session start", () => {
	const h = harness();
	assert.ok(selectionPicker(h.pi));
	h.emit("session_shutdown");
	assert.equal(selectionPicker(h.pi), undefined);
	h.emit("session_start");
	assert.ok(selectionPicker(h.pi));
});
