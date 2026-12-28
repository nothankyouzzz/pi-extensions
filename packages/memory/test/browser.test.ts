import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createMemoryBrowser, type MemoryBrowserAction, type MemoryBrowserGroups } from "../src/browser.ts";
import type { MemoryItem } from "../src/store.ts";

function item(kind: MemoryItem["kind"], id: string, text: string, scope: MemoryItem["scope"] = "project", entryId: string | null = "entry-1"): MemoryItem {
	return {
		kind, id, text, scope, createdAt: "2025-01-01T00:00:00.000Z",
		...(scope === "project" ? { project: "a".repeat(64) } : {}),
		source: { sessionId: "session-1", entryId },
	};
}

function harness(groups: MemoryBrowserGroups, scope: MemoryItem["scope"] = "project") {
	let height = 22, closed = 0, redraws = 0;
	let result: MemoryBrowserAction | undefined;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const ui = createMemoryBrowser(groups, scope, {
		theme, keys,
		height: () => height,
		redraw() { redraws++; },
		close(value) { closed++; result = value; },
	});
	const draw = (width = 90) => ui.render(width).map(stripTerminalSequences).join("\n");
	const key = (data: string) => ui.handleInput!(data);
	const click = (x: number, y: number, type: "click" | "wheel" = "click", wheelDelta = 0) =>
		ui.handleMouse!({ type, button: "left", x, y, screenX: x, screenY: y, width: 90, height, shift: false, ctrl: false, alt: false, wheelDelta } as TuiMouseEvent);
	return {
		ui, draw, key, click,
		setHeight(value: number) { height = value; },
		get closed() { return closed; },
		get redraws() { return redraws; },
		get result() { return result; },
	};
}

test("quitting an expanded proposal never approves or inserts it", () => {
	for (const key of ["q", "\x03"]) {
		const h = harness({ project: [item("proposal", "12345678", "pending")], global: [] });
		h.key(" ");
		h.key(key);
		assert.equal(h.closed, 1);
		assert.equal(h.result, undefined);
	}
});

test("browser fits every size with CJK, controls, bidi, tabs and long previews", () => {
	const long = Array.from({ length: 80 }, (_, i) => `CJK 秘密 line ${i + 1} ${"很长的文本".repeat(8)}`).join("\n");
	const groups: MemoryBrowserGroups = {
		project: [
			item("proposal", "p1", `\x1b[31mred\x1b[0m\u202e hidden\n\tindented 秘密 ${"x".repeat(400)}`),
			item("note", "n1", `first\n${long}`, "project", "entry-秘密"),
		],
		global: [item("note", "g1", "全局记忆", "global", null)],
	};
	const h = harness(groups);
	for (const height of [1, 3, 6, 12, 22]) {
		h.setHeight(height);
		for (const width of [1, 3, 8, 16, 24, 40, 70, 96]) {
			const lines = h.ui.render(width);
			assertFits(lines, width, height);
			const joined = lines.map(stripTerminalSequences).join("");
			assert.doesNotMatch(joined, /\x1b\[31m|\x1b\]|\u202e|\u0000/);
		}
	}
	h.setHeight(14);
	assert.ok(h.ui.render(92).length <= 14);
	h.key(" ");
	for (const width of [1, 8, 24, 40, 70, 96]) {
		const lines = h.ui.render(width);
		assertFits(lines, width, 14);
	}
	assert.match(h.draw(70), /Preview/);
	assert.match(h.draw(70), /Source · session/);
	h.key("\x1b");
	assert.doesNotMatch(h.draw(70), /Preview/);
	h.key("\t");
	assert.match(h.draw(90), /Memory · Global · 1 note/);
	assert.match(h.draw(90), /全局记忆/);
	h.key(" ");
	assertFits(h.ui.render(1), 1, 14);
	assertFits(h.ui.render(8), 8, 14);
});

test("browser navigation, scope switch, preview and explicit actions use native keys", () => {
	const groups: MemoryBrowserGroups = {
		project: [
			item("proposal", "p1", "Proposal one"),
			item("note", "n1", "Note one\nsecond line"),
		],
		global: [item("note", "g1", "Global note", "global", null)],
	};
	let h = harness(groups);
	assert.match(h.draw(), /Memory · Project · 1 note · 1 pending/);
	assert.match(h.draw(), /› pending p1/);
	assert.match(h.draw(), /Proposal one/);
	assert.match(h.draw(), /Source · session session-1 · entry entry-1/);

	// Arrows and j/k move selection; preview follows the selected item.
	h.key("\x1b[B");
	assert.match(h.draw(), /Note · n1/);
	h.key("k");
	assert.match(h.draw(), /Pending proposal · p1/);
	h.key("j");
	assert.match(h.draw(), /Note · n1/);
	h.key("\x1b[F");
	assert.match(h.draw(), /Note · n1/);
	h.key("\x1b[H");
	assert.match(h.draw(), /Pending proposal · p1/);
	h.key("k");
	assert.match(h.draw(), /Pending proposal · p1/);
	h.key(" ");

	// Space toggles full preview; Escape backs out before closing.
	const fullPreview = h.ui.render(90);
	assertFits(fullPreview, 90, 22);
	assert.match(h.draw(), /Memory · Project · Preview · 1\/2/);
	assert.match(h.draw(), /Proposal one/);
	h.key("\x1b");
	assert.equal(h.closed, 0);
	assert.match(h.draw(), /Memory · Project · 1 note · 1 pending/);

	// Tab deliberately switches to global; empty actions do nothing.
	h.key("\t");
	assert.match(h.draw(), /Memory · Global · 1 note/);
	assert.match(h.draw(), /Global note/);
	assert.equal(h.closed, 0);
	h.key("\t");
	assert.match(h.draw(), /Memory · Project/);

	// Enter approves a proposal, appends an approved note, and a/s/e/d stay explicit.
	h.key("\r");
	assert.deepEqual(h.result, { action: "approve", id: "p1", kind: "proposal", scope: "project" });
	assert.equal(h.closed, 1);

	h = harness(groups);
	h.key("a");
	assert.equal(h.result?.action, "approve");
	h = harness(groups);
	h.key("s");
	assert.deepEqual(h.result, { action: "scope", id: "p1", kind: "proposal", scope: "project" });
	h = harness(groups);
	h.key("e");
	assert.equal(h.result?.action, "edit");
	h = harness(groups);
	h.key("d");
	assert.equal(h.result?.action, "delete");
	h = harness(groups);
	h.key("\x1b[3~");
	assert.equal(h.result?.action, "delete");

	h = harness(groups);
	h.key("\x1b[B");
	h.key("s");
	assert.equal(h.closed, 0); // scope action belongs to pending proposals only
	h.key("a");
	assert.equal(h.closed, 0);
	h.key("\r");
	assert.deepEqual(h.result, { action: "use", id: "n1", kind: "note", scope: "project" });
	h = harness(groups);
	h.key("\x1b[B");
	h.key("e");
	assert.deepEqual(h.result, { action: "edit", id: "n1", kind: "note", scope: "project" });
	h = harness(groups);
	h.key("\x1b[B");
	h.key("d");
	assert.deepEqual(h.result, { action: "delete", id: "n1", kind: "note", scope: "project" });

	// Global note actions carry the global scope; Ctrl+C and Esc close without action.
	h = harness(groups, "global");
	h.key("\r");
	assert.deepEqual(h.result, { action: "use", id: "g1", kind: "note", scope: "global" });
	h = harness(groups, "global");
	h.key("\x03");
	assert.equal(h.closed, 1);
	assert.equal(h.result, undefined);
	h = harness(groups);
	h.key("\x1b");
	assert.equal(h.closed, 1);
	assert.equal(h.result, undefined);
});

test("empty state, preview scrolling, mouse selection/wheel and dispose stay bounded", () => {
	const empty = harness({ project: [], global: [] });
	assert.match(empty.draw(), /No project memories/);
	assert.match(empty.draw(), /Esc closes/);
	empty.key("\r");
	empty.key("d");
	assert.equal(empty.closed, 0);
	empty.key("\t");
	assert.match(empty.draw(), /No global memories/);
	empty.key("\x1b");
	assert.equal(empty.closed, 1);

	const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} 秘密`).join("\n");
	const groups: MemoryBrowserGroups = {
		project: [item("proposal", "p1", "Proposal 秘密"), item("note", "n1", long)],
		global: [],
	};
	let h = harness(groups);
	h.key("\x1b[B");
	h.key(" ");
	assert.match(h.draw(50), /Line 1 秘密/);
	assert.doesNotMatch(h.draw(50), /Line 40 秘密/);
	h.key("\x1b[6~");
	assert.match(h.draw(50), /Line \d+ 秘密/);
	assert.doesNotMatch(h.draw(50), /Line 1 秘密/);
	h.key("\x1b[H");
	h.key("\x1b");
	assert.match(h.draw(90), /Note · n1/);

	// Clicking the second visible row selects it; wheel moves selection.
	h = harness(groups);
	h.ui.render(90);
	assert.equal(h.click(10, 2)?.handled, true);
	assert.match(h.draw(90), /Note · n1/);
	assert.equal(h.click(10, 1)?.handled, true);
	assert.match(h.draw(90), /Pending proposal · p1/);
	assert.equal(h.click(10, 99), undefined);
	assert.match(h.draw(90), /Pending proposal · p1/);
	h = harness(groups);
	h.ui.render(90);
	assert.equal(h.click(1, 1, "wheel", 1)?.handled, true);
	h.key("\x1b[B");
	assert.match(h.draw(90), /Note · n1/);
	assert.equal(h.click(1, 1, "wheel", -1)?.handled, true);
	assert.equal(h.closed, 0);

	// Dispose suppresses input and rendering; close is idempotent.
	h = harness(groups);
	h.ui.dispose();
	assert.deepEqual(h.ui.render(80), []);
	h.key("\r");
	assert.equal(h.closed, 0);
	h = harness(groups);
	h.ui.close();
	h.key("\r");
	assert.equal(h.closed, 1);
	assert.equal(h.result, undefined);
});
