import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createBrowser, type BrowserComponent, type BrowserControls, type BrowserResult } from "../src/browser.ts";
import type { HistoryEntry, HistoryIndex } from "../src/history.ts";

function entry(id: string, role: "user" | "assistant", text: string, timestamp?: number): HistoryEntry {
	return {
		id, role, text, lower: text.toLowerCase(), length: text.length, truncated: false,
		...(timestamp !== undefined ? { timestamp } : {}),
	};
}

function sampleIndex(): HistoryIndex {
	const entries = [
		entry("u1", "user", "First question about alpha", 1_700_000_000_000),
		entry("a1", "assistant", "Visible answer ALPHA one", 1_700_000_001_000),
		entry("u2", "user", "CJK 秘密 question with literal a+b.*\nsecond line", 1_700_000_003_000),
		entry("a2", "assistant", Array.from({ length: 40 }, (_, i) => `Line ${i + 1} alpha detail`).join("\n"), 1_700_000_004_000),
	];
	const byId = new Map(entries.map(item => [item.id, item]));
	return { entries, byId, bookmarks: new Set(["a1"]) };
}

function harness(index = sampleIndex(), height = 22, keys = new KeybindingsManager(TUI_KEYBINDINGS)) {
	const state = {
		result: undefined as BrowserResult | undefined,
		closed: 0,
		redraws: 0,
		copied: [] as string[],
		bookmarks: [] as [string, boolean][],
		copyError: undefined as Error | undefined,
		bookmarkError: undefined as Error | undefined,
	};
	const controls: BrowserControls = {
		theme,
		keys: { matches: (data, key) => keys.matches(data, key) },
		height: () => height,
		redraw() { state.redraws++; },
		close(result) { state.closed++; state.result = result; },
		async copy(text) { state.copied.push(text); if (state.copyError) throw state.copyError; },
		bookmark(id, value) { state.bookmarks.push([id, value]); if (state.bookmarkError) throw state.bookmarkError; },
	};
	const ui = createBrowser(index, controls);
	const draw = (width = 90) => ui.render(width).map(stripTerminalSequences).join("\n");
	const type = (text: string) => { for (const ch of text) ui.handleInput!(ch); };
	return { ui, state, draw, type, height: (value: number) => { height = value; } };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("renders inside every width and height, including CJK and narrow terminals", () => {
	const { ui, height } = harness(sampleIndex(), 22);
	ui.focused = true;
	for (const h of [1, 3, 5, 7, 10, 22]) {
		height(h);
		for (const w of [1, 3, 8, 16, 24, 40, 70, 92]) {
			const lines = ui.render(w);
			assertFits(lines, w, h);
			assert.doesNotMatch(lines.join(""), /\x1b\[31m|\x1b\]/);
		}
	}
	height(22);
	assert.match(ui.render(90).join("\n"), /_pi:c/);
	ui.focused = false;
	assert.doesNotMatch(ui.render(90).join("\n"), /_pi:c/);
});

test("short, wrapped and multiline selections keep the centered list and preview anchored", () => {
	const { ui, height } = harness();
	const frame = (width: number) => ui.render(width).map(stripTerminalSequences);
	const geometry = (lines: string[]) => ({
		height: lines.length,
		divider: lines.findIndex(line => line.startsWith("│ ") && line.includes("─".repeat(10))),
	});
	for (const width of [90, 28]) {
		const long = frame(width);
		const expected = geometry(long);
		assert.ok(expected.divider > 0);
		assert.ok(expected.height < 22, "a short list should not fill the whole viewport");
		assert.match(long[expected.divider + 2], /Line 1 alpha/);
		ui.handleInput!("\x1b[B");
		assert.deepEqual(geometry(frame(width)), expected);
		ui.handleMouse!({ type: "wheel", wheelDelta: 1 } as TuiMouseEvent);
		const short = frame(width);
		assert.deepEqual(geometry(short), expected);
		assert.match(short[expected.divider + 2], /Visible answer/);
		assert.doesNotMatch(short.slice(expected.divider + 2).join("\n"), /Line 3 alpha/);
		ui.handleMouse!({ type: "click", button: "left", x: 8, y: 3 } as TuiMouseEvent);
		assert.deepEqual(geometry(frame(width)), expected);
	}
	height(10);
	const compact = frame(40);
	assert.ok(compact.length <= 10);
	assert.ok(geometry(compact).divider > 0);
	ui.handleInput!("\x1b[B");
	assert.deepEqual(geometry(frame(40)), geometry(compact));
});

test("search, role filters, bookmarks, preview and selection work from one keyboard flow", () => {
	const { ui, draw, type, state } = harness();
	assert.match(draw(), /\[All 4\].*User 2.*Assistant 2.*Bookmarked 1/);
	assert.match(draw(), /History · 4 matches/);
	assert.match(draw(), /Visible answer ALPHA one/);
	assert.match(draw(), /★/);
	type("秘密");
	assert.match(draw(), /1 match/);
	assert.match(draw(), /CJK 秘密 question/);
	assert.doesNotMatch(draw(), /Visible answer/);
	assert.match(draw(), /User · /);

	// Clear the query with the input's own editing keys, then filter roles.
	for (let i = 0; i < 2; i++) ui.handleInput!("\x7f");
	assert.match(draw(), /4 matches/);
	ui.handleInput!("\t");
	assert.match(draw(), /History · User · 2 matches/);
	assert.match(draw(), /\[User 2\]/);
	assert.doesNotMatch(draw(), /Visible answer ALPHA one/);
	ui.handleInput!("\t");
	assert.match(draw(), /History · Assistant · 2 matches/);
	assert.doesNotMatch(draw(), /First question/);
	ui.handleInput!("\t");
	assert.match(draw(), /History · Bookmarked · 1 match/);
	assert.match(draw(), /Visible answer ALPHA one/);
	ui.handleInput!("\x1b[Z");
	assert.match(draw(), /History · Assistant · 2 matches/);

	// Newest-first selection: first assistant entry is a2; Down moves to a1.
	assert.match(draw(), /Line 1 alpha detail/);
	ui.handleInput!("\x1b[B");
	assert.match(draw(), /Visible answer ALPHA one/);
	ui.handleInput!("\x1b[A");
	assert.match(draw(), /Line 1 alpha detail/);

	// Enter opens the full preview; scrolling changes the visible excerpt, Esc returns.
	ui.handleInput!("\r");
	assert.match(draw(), /History · Preview · 1\/2/);
	assert.match(draw(), /Line 1 alpha detail/);
	assert.doesNotMatch(draw(), /Line 30 alpha detail/);
	ui.handleInput!("\x1b[6~");
	assert.match(draw(), /Line 2[0-9] alpha detail/);
	ui.handleInput!("\x1b");
	assert.match(draw(), /Assistant 2/);
	assert.equal(state.closed, 0);
	ui.handleInput!("\x1b");
	assert.equal(state.closed, 1);
	assert.equal(state.result, undefined);
});

test("copy, bookmark and insert actions are explicit and recover from failures", async () => {
	const { ui, draw, type, state } = harness();
	assert.equal(state.redraws, 0);
	// Copy selected message with Alt+C.
	ui.handleInput!("\x1b[99;3u");
	await flush();
	assert.deepEqual(state.copied, [sampleIndex().entries[3].text]);
	assert.match(draw(), /Copied message/);
	state.copyError = new Error("private clipboard failure");
	ui.handleInput!("\x1b[99;3u");
	await flush();
	assert.match(draw(), /Copy failed/);
	assert.doesNotMatch(draw(), /private clipboard/);
	state.copyError = undefined;

	// Bookmark toggling updates counts, stars and the Bookmarked filter.
	ui.handleInput!("\x1b[98;5u");
	assert.deepEqual(state.bookmarks, [["a2", true]]);
	assert.match(draw(), /Bookmarked 2/);
	assert.match(draw(), /Bookmarked/);
	ui.handleInput!("\x1b[98;5u");
	assert.deepEqual(state.bookmarks, [["a2", true], ["a2", false]]);
	state.bookmarkError = new Error("cannot save");
	ui.handleInput!("\x1b[98;5u");
	assert.match(draw(), /Bookmark not saved/);
	state.bookmarkError = undefined;

	// Insert returns the selected entry and closes without touching the draft itself.
	ui.handleInput!("\x1b[105;3u");
	assert.equal(state.closed, 1);
	assert.equal(state.result?.action, "insert");
	assert.equal(state.result?.entry.id, "a2");
	assert.deepEqual(ui.render(90), []);
	ui.handleInput!("x");
	assert.equal(state.closed, 1);

	// A second browser can also insert via Ctrl+Enter.
	const second = harness();
	second.ui.handleInput!("\x1b[13;5u");
	assert.equal(second.state.closed, 1);
	assert.equal(second.state.result?.entry.id, "a2");
});

test("empty states, notices, mouse wheel/click and lifecycle cleanup", () => {
	const index = sampleIndex();
	index.bookmarks = new Set();
	const { ui, draw, type, state, height } = harness(index);
	type("no such phrase");
	assert.match(draw(), /No matches for "no such phrase"/);
	for (let i = 0; i < "no such phrase".length; i++) ui.handleInput!("\x7f");
	assert.match(draw(), /4 matches/);
	ui.handleInput!("\t");
	ui.handleInput!("\t");
	ui.handleInput!("\t");
	assert.match(draw(), /No bookmarked messages/);
	ui.handleInput!("\t");
	draw();

	// Click the second list row (framed: top border + search + tabs => first list row y=3).
	const click: TuiMouseEvent = {
		type: "click", button: "left", x: 10, y: 4, screenX: 10, screenY: 4, width: 90, height: 22,
		shift: false, ctrl: false, alt: false,
	};
	assert.equal(ui.handleMouse!(click)?.handled, true);
	assert.match(draw(), /CJK 秘密 question/);
	assert.equal(ui.handleMouse!({ ...click, type: "wheel", wheelDelta: -1 })?.handled, true);
	assert.match(draw(), /Line 1 alpha detail/);

	height(8);
	assertFits(ui.render(40), 40, 8);
	ui.invalidate();
	height(22);
	assert.match(draw(), /Line 1 alpha detail/);
	ui.dispose();
	ui.close();
	assert.equal(state.closed, 0);
	assert.deepEqual(ui.render(90), []);
});

test("query inputs cannot inject terminal controls or bidi markers", () => {
	const { ui, draw } = harness();
	ui.handleInput!("\x1b[200~bad\u202e\x1b[31m text\x1b[201~");
	const rendered = ui.render(90).join("\n");
	assert.doesNotMatch(rendered, /\x1b\[31m|\u202e/);
	assert.match(draw(), /No matches/);
});
