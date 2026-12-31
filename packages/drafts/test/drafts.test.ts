import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createBrowser, type DraftAction, type DraftBrowserComponent } from "../src/browser.ts";
import drafts, { DraftStash, MAX_DRAFT_CHARS, MAX_DRAFTS } from "../src/index.ts";


// The repository test runner may itself be launched from a worker session.
const workerKeys = ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"] as const;
const savedWorkerEnv = new Map<string, string | undefined>();
for (const key of workerKeys) {
	savedWorkerEnv.set(key, process.env[key]);
	delete process.env[key];
}
after(() => {
	for (const key of workerKeys) {
		const value = savedWorkerEnv.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("stash bounds count and size, deduplicates, rejects image placeholders and switches safely", () => {
	const stash = new DraftStash();
	assert.deepEqual(stash.add(""), { ok: false, error: "empty" });
	assert.deepEqual(stash.add("see [image #1]"), { ok: false, error: "image" });
	assert.deepEqual(stash.add("x".repeat(MAX_DRAFT_CHARS + 1)), { ok: false, error: "too-large" });

	for (let i = 0; i < MAX_DRAFTS; i++) {
		assert.equal(stash.add(`draft ${i}`).ok, true);
	}
	assert.equal(stash.size, MAX_DRAFTS);
	assert.deepEqual(stash.add("overflow"), { ok: false, error: "full" });
	// Re-stashing existing text is allowed at capacity and moves it to the top.
	const moved = stash.add("draft 0");
	assert.equal(moved.ok, true);
	assert.equal(stash.size, MAX_DRAFTS);
	assert.equal(stash.latest()?.text, "draft 0");
	assert.equal(stash.add("overflow").ok, false);

	// Switching at capacity swaps the active text in without losing the selection.
	const before = stash.snapshot();
	const switched = stash.switchDraft(stash.latest()!.id, "active draft");
	assert.equal(switched.ok, true);
	if (!switched.ok) return;
	assert.equal(switched.text, "draft 0");
	assert.equal(switched.stashedCurrent, true);
	assert.equal(stash.size, MAX_DRAFTS);
	assert.equal(stash.latest()?.text, "active draft");
	assert.equal(stash.get(stash.latest()!.id)?.text, "active draft");

	// Invalid active text leaves the stash untouched.
	const current = stash.snapshot();
	const rejected = stash.switchDraft(stash.list()[1]!.id, "bad [image #2]");
	assert.deepEqual(rejected, { ok: false, error: "image" });
	assert.deepEqual(stash.snapshot(), current);
	stash.restore(before);
	assert.equal(stash.list().length, MAX_DRAFTS);
	assert.equal(stash.get("d99"), undefined);
	assert.equal(stash.remove(stash.latest()!.id)?.text, "draft 0");
	assert.equal(stash.remove("missing"), undefined);
	stash.clear();
	assert.equal(stash.size, 0);
});

function browserHarness(texts: readonly string[], height = 22) {
	const stash = new DraftStash();
	for (const text of texts) stash.add(text);
	const state = { closed: 0, result: undefined as DraftAction | undefined, redraws: 0 };
	let currentHeight = height;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const ui = createBrowser(stash, {
		theme,
		keys,
		height: () => currentHeight,
		redraw() { state.redraws++; },
		close(result) { state.closed++; state.result = result; },
	});
	return {
		stash,
		ui,
		state,
		height(value: number) { currentHeight = value; },
		draw(width = 90) { return ui.render(width).map(stripTerminalSequences).join("\n"); },
	};
}

test("browser fits every size with CJK, controls and large text", () => {
	const long = Array.from({ length: 120 }, (_, i) => `CJK 秘密 line ${i + 1} ${"很长的文本".repeat(8)}`).join("\n");
	const b = browserHarness([
		"first\nsecond line",
		`\x1b[31mred\x1b[0m\u202e hidden\n\tindented 秘密`,
		long,
	]);
	for (const h of [1, 3, 6, 12, 22]) {
		b.height(h);
		for (const w of [1, 3, 8, 16, 24, 40, 70, 92]) {
			const lines = b.ui.render(w);
			assertFits(lines, w, h);
			const joined = lines.join("");
			assert.doesNotMatch(joined, /\x1b\[31m|\x1b\]|\u202e/);
		}
	}
	b.height(22);
	b.ui.handleInput!(" ");
	assertFits(b.ui.render(40), 40, 22);
});

test("browser keyboard preview, switch, insert, remove and close actions are explicit", () => {
	let b = browserHarness(["first", "second 秘密", "third"]);
	assert.match(b.draw(), /Drafts · 3 drafts/);
	assert.match(b.draw(), /› third/);
	assert.match(b.draw(), /Preview · 1\/3/);

	b.ui.handleInput!("\x1b[B");
	assert.match(b.draw(), /› second 秘密/);
	assert.match(b.draw(), /Preview · 2\/3/);
	b.ui.handleInput!("\x1b[A");
	assert.match(b.draw(), /› third/);

	// Space toggles full preview; Esc backs out to the list, then closes.
	b.ui.handleInput!(" ");
	assert.match(b.draw(), /Drafts · Preview · 1\/3/);
	b.ui.handleInput!("\x1b");
	assert.match(b.draw(), /Drafts · 3 drafts/);
	assert.equal(b.state.closed, 0);
	b.ui.handleInput!("\x1b");
	assert.equal(b.state.closed, 1);
	assert.equal(b.state.result, undefined);

	// Enter switches the selected draft.
	b = browserHarness(["first", "second"]);
	b.ui.handleInput!("\r");
	assert.equal(b.state.closed, 1);
	assert.equal(b.state.result?.action, "switch");
	assert.equal(b.stash.get(b.state.result!.id)?.text, "second");

	// Alt+I and Ctrl+Enter insert the selected draft.
	b = browserHarness(["first"]);
	b.ui.handleInput!("\x1b[105;3u");
	assert.equal(b.state.result?.action, "insert");
	assert.equal(b.stash.size, 1);
	b = browserHarness(["first"]);
	b.ui.handleInput!("\x1b[13;5u");
	assert.equal(b.state.closed, 1);
	assert.equal(b.state.result?.action, "insert");

	// Delete and Alt+D remove in place, including several drafts and the last one.
	b = browserHarness(["first", "second", "third"]);
	b.ui.handleInput!("\x1b[3~");
	assert.equal(b.state.closed, 0);
	assert.equal(b.stash.size, 2);
	assert.match(b.draw(), /› second/);
	assert.match(b.draw(), /Draft removed/);
	b.ui.handleInput!("\x1bd");
	assert.equal(b.stash.size, 1);
	assert.match(b.draw(), /› first/);
	b.ui.handleInput!("\x1bd");
	assert.equal(b.stash.size, 0);
	assert.match(b.draw(), /No drafts on this branch/);
	assert.match(b.draw(), /Last draft removed/);
	b.ui.handleInput!("\x1b[3~");
	assert.equal(b.stash.size, 0);
	b.ui.invalidate();
	b.ui.handleInput!("\x1b");
	assert.equal(b.state.closed, 1);
	assert.equal(b.state.result, undefined);

	// Ctrl+C closes without an action, and dispose suppresses later input.
	b = browserHarness(["first"]);
	b.ui.handleInput!("\x03");
	assert.equal(b.state.closed, 1);
	b.ui.handleInput!("\r");
	assert.equal(b.state.closed, 1);
	b = browserHarness(["first"]);
	b.ui.dispose();
	assert.deepEqual(b.ui.render(80), []);
	b.ui.handleInput!("\r");
	b.ui.close();
	assert.equal(b.state.closed, 0);
});

test("browser preview scrolls long drafts and mouse selects rows", () => {
	const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n");
	let b = browserHarness([long], 12);
	b.ui.render(40);
	b.ui.handleInput!(" ");
	assert.match(b.draw(40), /Line 1/);
	assert.doesNotMatch(b.draw(40), /Line 30/);
	b.ui.handleInput!("\x1b[6~");
	assert.match(b.draw(40), /Line 9/);
	b.ui.handleInput!("\x1b[5~");
	assert.match(b.draw(40), /Line 1/);
	b.ui.handleInput!("\x1b[F");
	assert.match(b.draw(40), /Line 30/);
	b.ui.handleInput!("\x1b[H");
	assert.match(b.draw(40), /Line 1/);
	b.ui.handleInput!("\x1b[B");
	assert.match(b.draw(40), /Line 2/);

	b = browserHarness(["first", "second 秘密", "third"], 22);
	const click: TuiMouseEvent = {
		type: "click", button: "left", x: 10, y: 2, screenX: 10, screenY: 2,
		width: 90, height: 22, shift: false, ctrl: false, alt: false,
	};
	b.ui.render(90);
	assert.equal(b.ui.handleMouse!(click)?.handled, true);
	assert.match(b.draw(), /Preview · 2\/3/);
	assert.match(b.draw(), /› second 秘密/);
	assert.equal(b.ui.handleMouse!({ ...click, type: "wheel", wheelDelta: 1 })?.handled, true);
	assert.match(b.draw(), /Preview · 3\/3/);
	assert.equal(b.ui.handleMouse!({ ...click, type: "wheel", wheelDelta: -1 })?.handled, true);
	assert.match(b.draw(), /Preview · 2\/3/);
	assert.equal(b.ui.handleMouse!({ ...click, y: 20 }), undefined);
	assert.match(b.draw(), /Preview · 2\/3/);
});

interface Notice {
	message: string;
	level: string;
}

function extensionFixture(initial = "") {
	let editor = initial;
	let failGet = false;
	let failSet = false;
	let component: DraftBrowserComponent | undefined;
	let customOptions: unknown;
	let redraws = 0;
	const notices: Notice[] = [];
	const handlers = new Map<string, (event?: unknown) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
	const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> | void }>();
	const tools: unknown[] = [];
	const pi = {
		on(name: string, handler: (event?: unknown) => unknown) { handlers.set(name, handler); },
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> | void }) { commands.set(name, options); },
		registerShortcut(key: string, options: { handler: (ctx: unknown) => Promise<void> | void }) { shortcuts.set(key, options); },
		registerTool(options: unknown) { tools.push(options); },
	};
	drafts(pi as unknown as ExtensionAPI);
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			getEditorText() {
				if (failGet) throw new Error("read failure");
				return editor;
			},
			setEditorText(text: string) {
				if (failSet) throw new Error("write failure");
				editor = text;
			},
			notify(message: string, level = "info") { notices.push({ message, level }); },
			custom(factory: (...params: unknown[]) => DraftBrowserComponent, options: unknown) {
				customOptions = options;
				return new Promise(resolve => {
					const tui = { terminal: { rows: 22 }, requestRender() { redraws++; } };
					component = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), resolve);
				});
			},
		},
	};
	return {
		ctx,
		notices,
		handlers,
		commands,
		shortcuts,
		tools,
		get editor() { return editor; },
		get component() { return component; },
		get customOptions() { return customOptions; },
		get redraws() { return redraws; },
		setFailGet(value: boolean) { failGet = value; },
		setFailSet(value: boolean) { failSet = value; },
		emit(name: string, event: unknown = {}) { handlers.get(name)?.(event); },
		shortcut() { void shortcuts.get("alt+s")!.handler(ctx); },
		runCommand() { return commands.get("drafts")!.handler("", ctx); },
		draw(width = 90) { return component!.render(width).map(stripTerminalSequences).join("\n"); },
	};
}

test("worker environment is skipped before registering anything", () => {
	const previous = process.env.PI_SWARM_MEMBER;
	process.env.PI_SWARM_MEMBER = "1";
	try {
		const f = extensionFixture();
		assert.equal(f.shortcuts.size, 0);
		assert.equal(f.commands.size, 0);
		assert.equal(f.handlers.size, 0);
		assert.deepEqual(f.tools, []);
	} finally {
		if (previous === undefined) delete process.env.PI_SWARM_MEMBER;
		else process.env.PI_SWARM_MEMBER = previous;
	}
});

test("alt+s stashes and restores latest without auto-send or lost drafts", () => {
	const f = extensionFixture("first draft");
	assert.equal(f.shortcuts.has("alt+s"), true);
	assert.equal(f.commands.has("drafts"), true);
	assert.deepEqual(f.tools, []);
	f.shortcut();
	assert.equal(f.editor, "");
	assert.match(f.notices.at(-1)!.message, /Draft stashed \(1 stashed\)/);
	f.ctx.ui.setEditorText("second draft");
	f.shortcut();
	assert.equal(f.editor, "");
	assert.match(f.notices.at(-1)!.message, /Draft stashed \(2 stashed\)/);
	f.shortcut();
	assert.equal(f.editor, "second draft");
	assert.match(f.notices.at(-1)!.message, /Restored latest draft \(1 stashed\)/);
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, "first draft");
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, "");
	assert.equal(f.notices.at(-1)!.level, "info");
	assert.match(f.notices.at(-1)!.message, /No stashed drafts/);
});

test("bounds, image placeholders and editor failures leave drafts intact", () => {
	const f = extensionFixture();
	f.ctx.ui.setEditorText("x".repeat(MAX_DRAFT_CHARS + 1));
	f.shortcut();
	assert.equal(f.editor.length, MAX_DRAFT_CHARS + 1);
	assert.match(f.notices.at(-1)!.message, /too large/);
	assert.equal(f.notices.at(-1)!.level, "warning");

	f.ctx.ui.setEditorText("image [image #1] stays in editor");
	f.shortcut();
	assert.equal(f.editor, "image [image #1] stays in editor");
	assert.match(f.notices.at(-1)!.message, /image placeholder/);

	f.setFailGet(true);
	f.shortcut();
	assert.match(f.notices.at(-1)!.message, /Could not read/);
	f.setFailGet(false);

	// A failed clear keeps the draft in both the editor and the stash.
	f.ctx.ui.setEditorText("keep me");
	f.setFailSet(true);
	f.shortcut();
	assert.equal(f.editor, "keep me");
	assert.match(f.notices.at(-1)!.message, /Could not save/);
	f.setFailSet(false);
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, ""); // nothing was added by the failed save
	f.ctx.ui.setEditorText("keep me");
	f.shortcut();
	assert.equal(f.editor, "");

	// A failed restore leaves the stash available for a later retry.
	f.ctx.ui.setEditorText("");
	f.setFailSet(true);
	f.shortcut();
	assert.equal(f.editor, "");
	assert.match(f.notices.at(-1)!.message, /Could not restore/);
	f.setFailSet(false);
	f.shortcut();
	assert.equal(f.editor, "keep me");

	// Fill the stash; overflow must not clear the editor.
	f.ctx.ui.setEditorText("");
	for (let i = 0; i < MAX_DRAFTS; i++) {
		f.ctx.ui.setEditorText(`draft ${i}`);
		f.shortcut();
	}
	f.ctx.ui.setEditorText("overflow");
	f.shortcut();
	assert.equal(f.editor, "overflow");
	assert.match(f.notices.at(-1)!.message, /stash is full/);
});

test("drafts command switches, inserts and removes multiple drafts", async () => {
	const f = extensionFixture("first");
	f.shortcut();
	f.ctx.ui.setEditorText("second");
	f.shortcut();
	f.ctx.ui.setEditorText("active");

	let pending = f.runCommand();
	assert.equal((f.customOptions as { overlay?: boolean }).overlay, true);
	assert.match(f.draw(), /Drafts · 2 drafts/);
	assert.match(f.draw(), /› second/);
	// A second command cannot open a duplicate list.
	await f.runCommand();
	assert.match(f.notices.at(-1)!.message, /already open/);
	f.component!.handleInput!("\r");
	await pending;
	assert.equal(f.editor, "second");
	assert.equal(f.notices.at(-1)!.message, "Switched draft (2 stashed).");

	// Reopen: the active editor draft was stashed and is now first.
	pending = f.runCommand();
	assert.match(f.draw(), /› active/);
	f.component!.handleInput!("\x1b[B");
	assert.match(f.draw(), /› first/);
	f.component!.handleInput!("\x1b[105;3u");
	await pending;
	assert.equal(f.editor, "second\nfirst");
	assert.equal(f.notices.at(-1)!.message, "Draft inserted into the editor.");

	// Insert did not consume the stash; remove both drafts in one session.
	pending = f.runCommand();
	assert.match(f.draw(), /Drafts · 2 drafts/);
	f.component!.handleInput!("\x1b[3~");
	assert.equal(f.notices.at(-1)!.message, "Draft inserted into the editor.");
	assert.match(f.draw(), /Draft removed/);
	f.component!.handleInput!("\x1b[3~");
	assert.match(f.draw(), /No drafts on this branch/);
	f.component!.handleInput!("\x1b");
	await pending;
	assert.equal(f.editor, "second\nfirst");

	await f.runCommand();
	assert.match(f.notices.at(-1)!.message, /No stashed drafts/);
});

test("switch refuses image drafts at capacity, swaps safely and rolls back write failures", async () => {
	const f = extensionFixture();
	for (let i = 0; i < MAX_DRAFTS; i++) {
		f.ctx.ui.setEditorText(`draft ${i}`);
		f.shortcut();
	}
	f.ctx.ui.setEditorText("active draft");
	let pending = f.runCommand();
	f.component!.handleInput!("\r");
	await pending;
	assert.equal(f.editor, `draft ${MAX_DRAFTS - 1}`);
	assert.equal(f.notices.at(-1)!.message, `Switched draft (${MAX_DRAFTS} stashed).`);
	pending = f.runCommand();
	assert.match(f.draw(40), /active draft/);
	f.component!.handleInput!("\x1b");
	await pending;

	// Current editor text with an image placeholder cannot be replaced or stashed.
	f.ctx.ui.setEditorText("image [image #1]");
	pending = f.runCommand();
	assert.match(f.draw(), /Drafts · \d+ drafts/);
	f.component!.handleInput!("\r");
	await pending;
	assert.equal(f.editor, "image [image #1]");
	assert.match(f.notices.at(-1)!.message, /Cannot switch: .*image placeholder/);
	// The selected draft is still present after the refusal.
	pending = f.runCommand();
	assert.match(f.draw(), /Preview/);
	f.component!.handleInput!("\x1b");
	await pending;

	// A failed editor write restores the stash snapshot.
	const before = f.notices.length;
	f.ctx.ui.setEditorText("replace me");
	f.setFailSet(true);
	pending = f.runCommand();
	f.component!.handleInput!("\r");
	await pending;
	assert.equal(f.editor, "replace me");
	assert.match(f.notices[before]!.message, /Could not switch drafts/);
	f.setFailSet(false);
	pending = f.runCommand();
	assert.match(f.draw(), /Drafts · 20 drafts/);
	assert.match(f.draw(), /› active draft/);
	f.component!.handleInput!("\x1b");
	await pending;
	assert.equal(f.editor, "replace me");
});

test("branch changes, shutdown, reload and stale actions reset the list safely", async () => {
	const f = extensionFixture();
	f.ctx.ui.setEditorText("one");
	f.shortcut();
	f.ctx.ui.setEditorText("two");
	f.shortcut();
	f.ctx.ui.setEditorText("active");

	let pending = f.runCommand();
	const component = f.component!;
	assert.match(f.draw(), /two/);
	f.emit("session_tree", { newLeafId: "old", oldLeafId: "old" });
	assert.match(f.draw(), /two/);
	f.emit("session_tree", { newLeafId: "new", oldLeafId: "old" });
	await pending;
	assert.deepEqual(component.render(80), []);
	assert.equal(f.editor, "active");
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, "");
	assert.match(f.notices.at(-1)!.message, /No stashed drafts/);

	// Switching while a branch change arrives before the handler resumes is ignored.
	f.ctx.ui.setEditorText("old");
	f.shortcut();
	f.ctx.ui.setEditorText("active");
	pending = f.runCommand();
	f.component!.handleInput!("\r");
	f.emit("session_tree", { newLeafId: "other" });
	await pending;
	assert.equal(f.editor, "active");

	// Shutdown/reload closes any open list and clears all drafts.
	f.ctx.ui.setEditorText("three");
	f.shortcut();
	pending = f.runCommand();
	const openOnShutdown = f.component!;
	f.emit("session_shutdown", { reason: "reload" });
	await pending;
	assert.deepEqual(openOnShutdown.render(80), []);
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, "");
	assert.match(f.notices.at(-1)!.message, /No stashed drafts/);

	f.ctx.ui.setEditorText("four");
	f.shortcut();
	f.emit("session_start", { reason: "startup" });
	f.ctx.ui.setEditorText("");
	f.shortcut();
	assert.equal(f.editor, "");

	// Noninteractive modes do not open the TUI list.
	f.emit("session_start", { reason: "startup" });
	f.ctx.ui.setEditorText("five");
	f.shortcut();
	f.ctx.mode = "print";
	await f.runCommand();
	assert.match(f.notices.at(-1)!.message, /requires interactive mode/);
});

test("standard keybindings do not claim alt+s", () => {
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const bindings = keys.getResolvedBindings();
	for (const value of Object.values(bindings)) {
		const list = Array.isArray(value) ? value : [value];
		assert.ok(!list.includes("alt+s"));
	}
});
