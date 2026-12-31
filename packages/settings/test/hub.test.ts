import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { choices, defineShortcuts, offerSettings, onOff, offOn, sessionTool } from "@nothankyouzzz/pi-kit/extension";
import { theme, assertFits } from "../../../test-utils/tui.ts";
import { conflicts, terminalKeys } from "../src/shortcuts.ts";
import settings, { discover } from "../src/index.ts";

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-prefs-"));
	t.after(() => rmSync(home, { force: true, recursive: true }));
	const listeners = new Map<string, Set<(v: unknown) => void>>();
	const callbacks = new Map<string, () => void>();
	let command!: RegisteredCommand, view: Component | undefined, approve = false, changeBranch = false;
	let overlay: boolean | undefined;
	const pi = {
		on(name: string, handler: () => void) { callbacks.set(name, handler); },
		events: {
			on(key: string, fn: (v: unknown) => void) { const list = listeners.get(key) ?? new Set(); list.add(fn); listeners.set(key, list); },
			emit(key: string, data: unknown) { for (const fn of listeners.get(key) ?? []) fn(data); },
		},
		registerCommand(name: string, cmd: RegisteredCommand) { assert.equal(name, "prefs"); command = cmd; },
	} as unknown as ExtensionAPI;
	const notices: string[] = [];
	const ctx = {
		mode: "tui", hasUI: true, cwd: home, isIdle: () => true, sessionManager: { getSessionId: () => "one" },
		ui: {
			notify: (text: string) => notices.push(text),
			custom: (factory: (...args: unknown[]) => Component, options: { overlay?: boolean }) => new Promise(resolve => {
				overlay = options.overlay;
				view = factory({ terminal: { rows: 24 } }, theme, getKeybindings(), resolve);
			}),
			select: async (_: string, options: string[]) => options.find(v => v.startsWith("On")),
			confirm: async () => { if (changeBranch) callbacks.get("session_tree")!(); return approve; },
		},
	} as unknown as ExtensionCommandContext;
	settings(pi);
	const prefs = choices("test", { bell: offOn, visible: onOff }, home);
	const source = { id: "sample", category: "ui" as const, items: () => [
		prefs.item("bell", "Ring bell", "Notify", value => value === "On" ? "Confirm" : undefined),
		prefs.item("visible", "Statusline", "Current layout"),
	] };
	return {
		pi, ctx, notices, prefs, home, file: join(home, "test.json"), source,
		open: (args = "") => command.handler(args, ctx),
		get overlay() { return overlay; },
		allow(branch = false) { approve = true; changeBranch = branch; },
		key: (key: string) => view!.handleInput!(key),
		render(width = 84) {
			const lines = [...view!.render(width)];
			assertFits(lines, width, 22);
			return stripTerminalSequences(lines.join("\n"));
		},
	};
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("discovers providers regardless of load order, deduplicates and never writes when browsing", async t => {
	const h = fixture(t);
	await h.open();
	assert.match(h.notices[0], /No loaded/);
	offerSettings(h.pi, h.source);
	offerSettings(h.pi, h.source);
	offerSettings(h.pi, { id: "bad", category: "context", items: () => { throw new Error("private"); } });
	assert.equal(discover(h.pi, h.ctx).length, 2);
	const opened = h.open("sample");
	for (const width of [1, 23, 32, 54, 74, 101]) h.render(width);
	assert.match(h.render(), /Statusline/);
	h.key("b");
	assert.doesNotMatch(h.render(), /Statusline/);
	h.key("\x1b");
	assert.match(h.render(), /Statusline/);
	h.key("\x1b");
	await opened;
	assert.equal(existsSync(h.file), false);
	assert.doesNotMatch(h.notices.join(" "), /private/);
});

test("cancel, explicit approval, cold load, per-item reset, stale confirmation", async t => {
	const h = fixture(t);
	offerSettings(h.pi, h.source);
	const opened = h.open("ui");
	h.key("\r"); await tick();
	assert.equal(existsSync(h.file), false);
	h.allow();
	h.key("\r"); await tick();
	assert.equal(h.prefs.get("bell"), "On");
	assert.equal(choices("test", { bell: offOn, visible: onOff }, h.home).get("bell"), "On");
	h.key("\x12"); await tick();
	assert.equal(h.prefs.get("bell"), "Off");
	h.allow(true);
	h.key("\r");
	await opened;
	assert.equal(h.prefs.get("bell"), "Off");
});

test("busy sessions can browse, confirm, edit and reset normal settings without opening a second panel", async t => {
	const h = fixture(t);
	offerSettings(h.pi, h.source);
	h.ctx.isIdle = () => false;
	h.allow();
	const opened = h.open("ui");
	assert.equal(h.overlay, false);
	assert.match(h.render(), /Ring bell/);
	await h.open();
	assert.match(h.notices.at(-1)!, /already open/);
	h.key("\r"); await tick();
	assert.equal(h.prefs.get("bell"), "On");
	h.key("\x12"); await tick();
	assert.equal(h.prefs.get("bell"), "Off");
	h.key("\x1b"); await opened;
});

test("tool selection stays fixed while busy, including reset and a run starting during confirmation", async t => {
	const h = fixture(t);
	let idle = false, changes = 0;
	h.ctx.isIdle = () => idle;
	h.pi.getActiveTools = () => [];
	h.pi.setActiveTools = () => { changes++; };
	h.pi.appendEntry = () => {};
	const access = sessionTool(h.pi, "temporary", "Temporary access", "Grant for this session.");
	offerSettings(h.pi, { id: "access", category: "context", items: () => [access()] });
	const opened = h.open("context");
	h.key("\r"); await tick();
	h.key("\x12"); await tick();
	assert.equal(h.notices.filter(s => /when Pi is idle/.test(s)).length, 2);
	assert.equal(changes, 0);
	idle = true;
	h.ctx.ui.confirm = async () => { idle = false; return true; };
	h.key("\r"); await tick();
	assert.equal(changes, 0);
	idle = true;
	h.ctx.ui.confirm = async () => true;
	h.key("\r"); await tick();
	assert.equal(changes, 1);
	assert.equal(h.overlay, false);
	h.key("\x1b"); await opened;
});

test("aborting a live run closes its panel and permits a fresh visit", async t => {
	const h = fixture(t);
	offerSettings(h.pi, h.source);
	const controller = new AbortController();
	Object.assign(h.ctx, { isIdle: () => false, signal: controller.signal });
	const opened = h.open();
	controller.abort();
	await opened;
	Object.assign(h.ctx, { isIdle: () => true, signal: undefined });
	const next = h.open();
	assert.equal(h.overlay, true);
	h.key("\x1b"); await next;
	assert.equal(existsSync(h.file), false);
});

test("shortcut browser searches by key, rejects duplicates, applies local edits immediately and resets one key", async t => {
	const h = fixture(t);
	const chat = defineShortcuts("btw", "BTW", {
		hide: ["Alt+M", "Hide chat", "Keep draft"], insert: ["Alt+I", "Insert", "Insert selected answer"],
	});
	const current = chat.register(h.pi, h.home);
	defineShortcuts("images", "Editor", { review: ["Alt+I", "Images", "Review images"] }).register(h.pi, h.home);
	h.ctx.ui.select = async (_, values) => values.find(v => v.startsWith("Alt+I"));
	const opened = h.open("shortcuts");
	for (const c of "alt+m") h.key(c);
	assert.match(h.render(), /Hide chat/);
	h.key("\r"); await tick();
	assert.match(h.notices.at(-1)!, /already used by BTW/);
	assert.equal(current().hide.key, "alt+m");
	h.key("\x1b");
	for (const c of "hide") h.key(c);
	h.ctx.ui.select = async (_, values) => values.find(v => v.startsWith("F6"));
	h.key("\r"); await tick();
	assert.equal(current().hide.key, "f6");
	const cold = fixture(t);
	assert.equal(chat.register(cold.pi, h.home)().hide.label, "F6");
	h.key("\x12"); await tick();
	assert.equal(current().hide.key, "alt+m");
	h.key("\x1b"); h.key("\x1b");
	await opened;
});

test("global shortcut edits need reload; reuse across scopes is not a conflict", async t => {
	const h = fixture(t);
	const images = defineShortcuts("images", "Editor", { review: ["Alt+I", "Images", "Review"] });
	const live = images.register(h.pi, h.home);
	defineShortcuts("drafts", "Editor", { stash: ["Alt+S", "Stash", "Store"] }).register(h.pi, h.home);
	defineShortcuts("btw", "BTW", { insert: ["Alt+I", "Insert", "Append"] }).register(h.pi, h.home);
	const rows = discover(h.pi, h.ctx);
	const row = rows.find(v => v.key === "review")!;
	const blocked = conflicts(row, rows, [{ id: "app.interrupt", label: "Cancel", keys: ["f5"] }], new Map([["alt+h", "Pane Left"]]));
	assert.equal(blocked.has("alt+i"), false);
	assert.match(blocked.get("alt+s")!, /Stash/);
	assert.match(blocked.get("alt+h")!, /WezTerm/);
	assert.match(blocked.get("f5")!, /Pi: Cancel/);
	await row.apply("F7", h.ctx);
	assert.equal(live().review.key, "alt+i");
	assert.match(h.notices.at(-1)!, /reload/);
	assert.equal(images.register(fixture(t).pi, h.home)().review.key, "f7");
});

test("WezTerm scan reads only normal table bindings and ignores private actions, copy mode and other modifiers", () => {
	const keys = terminalKeys(`return {
  keys = {
    { key = 'h', mods = 'ALT', action = act.ActivatePaneDirection 'Left' },
    { key = 'F3', mods = 'NONE', action = act.SendString 'private data' },
    { key = 'M', mods = 'CTRL', action = act.Hide },
  },
  key_tables = {
    copy_mode = {
      { key = 'm', mods = 'ALT', action = act.CopyMode 'MoveToStartOfLineContent' },
    }
  }
}`);
	assert.deepEqual([...keys], [["alt+h", "Pane Left"], ["f3", "Bound"]]);
	assert.throws(() => terminalKeys("invalid"), /Unrecognized/);
});

test("temporary authorization is revoked even when a transcript restores the old loadout", async () => {
	const branch: { type: string; customType: string; data: string }[] = [];
	let names = ["read"];
	function runtime() {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const pi = {
			on(event: string, handler: (event: unknown, ctx: unknown) => void) { handlers.set(event, handler); },
			getActiveTools: () => names, setActiveTools: (next: string[]) => { names = next; },
			appendEntry(customType: string, data: string) { branch.push({ type: "custom", customType, data }); },
		} as unknown as ExtensionAPI;
		const ctx = { sessionManager: { getBranch: () => branch } } as unknown as ExtensionCommandContext;
		const setting = sessionTool(pi, "sample", "Sample", "Temporarily allow sample");
		const emit = (event: string) => handlers.get(event)!({}, ctx);
		emit("session_start");
		return { emit, ctx, setting };
	}
	const h = runtime();
	assert.deepEqual(names, ["read"]);
	await h.setting().apply("On", h.ctx);
	assert.deepEqual(names, ["read", "sample"]);
	assert.equal(branch.length, 1);
	h.emit("session_shutdown");
	assert.deepEqual(names, ["read"]);
	names.push("sample");
	const next = runtime();
	assert.deepEqual(names, ["read"]);
	await next.setting().apply("On", next.ctx);
	next.emit("session_tree");
	assert.deepEqual(names, ["read"]);
});

test("malformed or concurrently changed preferences are not replaced", t => {
	const h = fixture(t);
	for (const content of ["{", '{"bell":"bad"}', '{"bell":"On"}']) {
		writeFileSync(h.file, content);
		assert.throws(() => h.prefs.set("bell", "On"));
		assert.equal(readFileSync(h.file, "utf8"), content);
	}
});
