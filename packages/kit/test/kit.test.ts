import assert from "node:assert/strict";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { meter, tabs, cell, singleLine, panel, viewport, navigation } from "../dist/ui.js";
import { duration, tokens, money } from "../dist/format.js";
import { summarizeUsage } from "../dist/usage.js";
import { assertFits, theme } from "../../../test-utils/tui.ts";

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
	assert.equal(tabs(theme, ["A","B"], 1), "A  B");
});

test("navigation honors keybindings, and viewports clamp after resize or a data reset", () => {
	assert.equal(navigation("\x1b[A", getKeybindings()), "up");
	assert.equal(navigation("j", getKeybindings()), "down");
	assert.equal(navigation("q", getKeybindings()), undefined);
	assert.equal(navigation("j", { matches: (_, action) => action === "tui.select.cancel" }), "cancel");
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
