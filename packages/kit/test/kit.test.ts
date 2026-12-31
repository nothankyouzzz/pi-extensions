import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve, sep } from "node:path";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { textPreview, previewSnippet } from "../dist/preview.js";
import { toolText, meter, tabs, cell, singleLine, plainLine, panel, viewport, navigation, navStep, pair, relativeBar } from "../dist/ui.js";
import { duration, tokens, money, shortPath } from "../dist/format.js";
import { clipText, formatTime, sanitizeMessage } from "../dist/message.js";
import { summarizeUsage } from "../dist/usage.js";
import { assertFits, theme } from "../../../test-utils/tui.ts";

test("previews preserve whitespace, isolate cached items and clamp after resize", () => {
	const p = textPreview(theme);
	const a = { id: "a", text: "\n\tfirst\r\n\x1b[31mlast\x1b[0m\u202e" };
	assert.equal(previewSnippet(a.text), "first last");
	assert.deepEqual(p.rows(a, 10, 2).map(s => s.trimEnd()), ["", "  first"]);
	assert.ok(p.scroll(a, Infinity));
	assert.equal(p.scroll(a, 1), false);
	assert.deepEqual(p.rows(a, 10, 2).map(s => s.trimEnd()), ["  first", "last"]);
	assert.deepEqual(p.rows(a, 20, 4).map(s => s.trimEnd()), ["", "  first", "last"]);
	p.reset();
	assert.deepEqual(p.rows({ id: "b", text: "new" }, 20, 1).map(s => s.trimEnd()), ["new"]);
	for (const expanded of [true, false]) {
		const view = toolText("中文 🐈\nnext", expanded);
		assert.deepEqual(view.render(0), []);
		assert.deepEqual(view.render(1), ["…"]);
		view.invalidate();
		assert.equal(view.render(20).length, expanded ? 2 : 1);
	}
});

test("the frame and cells use terminal columns, including colored, wide and combining glyphs", () => {
	const text = "\x1b[34m中文 🐈 e\u0301\x1b[0m";
	for (let width = 0; width < 100; width++) {
		for (const align of ["left", "right"] as const) {
			assert.equal(visibleWidth(cell(text, width, align)), width);
		}
		const body = [text, "tiny"];
		const lines = panel({ width, theme, title: text, body, hint: "↑↓ scroll" });
		assertFits(lines, width, 5);
		if (width >= 8) assert.ok(lines.every(row => visibleWidth(row) === width));
	}
	assert.equal(cell("9", 3, "right"), "  9");
	assert.equal(stripTerminalSequences(singleLine(text + "\nfoo\t ")), "中文 🐈 e\u0301 foo");
	assert.equal(plainLine(text + "\x1b[2J\nfoo\t "), "中文 🐈 e\u0301 foo");
	assert.equal(plainLine("ok\u202efake\u2028row\u2066"), "ok fake row");
	assert.equal(tabs(theme, ["A","B"], 1), "A  B");
});

test("history and selection use the same safe text and Unicode clipping policy", () => {
	assert.equal(sanitizeMessage("\x1b[31mA\r\n\tB\u202e\x1b[0m"), "A\n  B");
	assert.deepEqual(clipText("A🐈", 2), { text: "A", truncated: true });
	assert.deepEqual(clipText("A🐈", 3), { text: "A🐈", truncated: false });
	assert.equal(formatTime(NaN), "");
});

test("paired labels preserve values or drop optional hints by terminal width", () => {
	const value = "\x1b[32m猫\x1b[39m";
	assert.equal(pair("Used", value, 8), "Used  " + value);
	assert.equal(stripTerminalSequences(pair("Used", value, 2)), "猫");
	assert.equal(pair("ID", "hint", 4, 2).trimEnd(), "ID");
	assert.equal(visibleWidth(pair("长标签", value, 6)), 6);
	assert.equal(pair("X", "Y", 0), "");
});

test("relative bars distinguish unknown, zero and small values and clamp at the peak", () => {
	const bar = (value?: number, max = 10) => relativeBar(theme, "mdLink", value, max, 4);
	assert.equal(bar(), "    ");
	assert.equal(bar(0, 0), "····");
	assert.equal(bar(0.01), "╸···");
	assert.equal(bar(5), "━━··");
	assert.equal(bar(12), "━━━━");
	assert.equal(relativeBar(theme, "success", 3, 5, 0), "");
});

test("home shortening respects directory boundaries and missing worker paths", () => {
	const home = resolve("home", "pi");
	const other = resolve("home", "pika");
	assert.equal(shortPath(home, home), "~");
	assert.equal(shortPath(resolve(home, "项目"), home), "~" + sep + "项目");
	assert.equal(shortPath(other, home), other);
	assert.equal(shortPath("", home), "");
});

test("navigation honors keybindings, and viewports clamp after resize or a data reset", () => {
	assert.equal(navigation("\x1b[A", getKeybindings()), "up");
	assert.equal(navigation("j", getKeybindings()), "down");
	assert.equal(navigation("q", getKeybindings()), undefined);
	assert.equal(navigation("j", { matches: (_, action) => action === "tui.select.cancel" }), "cancel");
	assert.equal(navStep("pageDown", 7), 7);
	assert.equal(navStep("pageUp", 7), -7);
	assert.equal(navStep("up", 7), -1);
	assert.equal(navStep("down", 7), 1);
	assert.equal(navStep("cancel", 7), 0);
	assert.equal(navStep(undefined, 7), 0);
	assert.deepEqual(viewport(6, 8, 3), { start: 3, end: 6 });
	assert.deepEqual(viewport(0, 8, 3), { start: 0, end: 0 });
	assert.deepEqual(viewport(6, -1, 8), { start: 0, end: 6 });
});

test("formatting keeps unavailable numbers distinct from real zeros", () => {
	assert.equal(duration(), "-");
	assert.equal(duration(0), "0ms");
	assert.equal(duration(1210), "1.21s");
	assert.equal(tokens(1500), "1.5k");
	assert.equal(tokens(1500000), "1.5M");
	assert.equal(money(0.01), "$0.010");
	assert.equal(money(0.01, 2), "$0.01");
	assert.equal(meter(0.5, 6), "███░░░");
	assert.equal(meter(2, 1), "█");
	assert.equal(meter(-1, 0), "");
});

test("billing cache share and latest assistant cache share are different quantities", () => {
	const sm = SessionManager.inMemory();
	const usage = {
		input: 20, cacheRead: 70, cacheWrite: 10, output: 20, reasoning: 10, totalTokens: 120,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
	};
	sm.appendMessage({ role: "assistant", api: "openai-responses", content: [], provider: "a", model: "test",
		stopReason: "stop", timestamp: 1, usage });
	sm.appendUsage("test", "b", "test", { ...usage, input: 90, cacheRead: 0 });
	const totals = summarizeUsage(sm.getEntries());
	assert.deepEqual(totals, { input: 200, output: 40, cost: 0.2, cached: 70, latestHitPercent: 70, sessionHitPercent: 35 });
	assert.equal(summarizeUsage([]).sessionHitPercent, undefined);
	const auxiliary = ["compaction", "branch_summary"].map(type => ({ type, usage })) as SessionEntry[];
	assert.equal(summarizeUsage(auxiliary).latestHitPercent, undefined);
	assert.equal(summarizeUsage(auxiliary).input, 200);
});
