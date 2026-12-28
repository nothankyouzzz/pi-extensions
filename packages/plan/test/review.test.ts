import assert from "node:assert/strict";
import { test } from "node:test";
import {
	KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS,
	type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createReview, type Decision, type ReviewScreen } from "../src/review.ts";

const left = "\x1b[D", right = "\x1b[C", enter = "\r", esc = "\x1b";
const home = "\x1b[H", end = "\x1b[F", pageDown = "\x1b[6~", pageUp = "\x1b[5~";

function open(plan: string, rows = 24) {
	const terminal = { rows, columns: 80 };
	const tui = { terminal, requestRender() {} } as unknown as TUI;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let result: Decision | undefined;
	let calls = 0;
	const screen = createReview(plan, tui, theme, keys, value => { calls++; result = value; });
	screen.focused = true;
	return {
		screen, terminal, keys,
		get result() { return result; },
		get calls() { return calls; },
		press(...data: string[]) { for (const input of data) screen.handleInput?.(input); },
		render(width: number, height = rows) {
			terminal.rows = height;
			return screen.render(width);
		},
		wheel(delta: number, width: number, height = rows) {
			const event: TuiMouseEvent = {
				type: "wheel", button: "none", x: 1, y: 1, screenX: 1, screenY: 1,
				width, height, shift: false, alt: false, ctrl: false, wheelDelta: delta,
			};
			return screen.handleMouse?.(event);
		},
	};
}

test("review renders safely on narrow terminals with CJK, controls and long lines", () => {
	const hostile = "# 计划 🐈\n\n" +
		`- Read src/index.ts ${"很长的中文内容🔍".repeat(14)}\n` +
		"- \x1b[2Jdanger\x1b[0m\t控制\x07 chars\n" +
		"- Short tail 结尾\n";
	for (const width of [0, 1, 2, 3, 4, 5, 8, 11, 12, 15, 20, 24, 40, 80]) {
		for (const height of [1, 2, 3, 4, 5, 7, 10, 24]) {
			const app = open(hostile);
			const lines = app.render(width, height);
			if (width === 0) {
				assert.deepEqual(lines, []);
				continue;
			}
			assertFits(lines, width, height);
			const joined = lines.join("\n");
			assert.doesNotMatch(joined, /\x1b\[2J|\x07/);
			for (const line of lines.map(stripTerminalSequences)) {
				assert.doesNotMatch(line, /[\x00-\x08\x0b-\x1f\x7f]/);
			}
		}
	}
	const app = open(hostile);
	const narrow = app.render(20, 8).join("\n");
	assert.match(narrow, /计划/);
	assert.match(narrow, /Cancel/);
	const wide = app.render(80, 12).join("\n");
	assert.match(wide, /Read src\/index\.ts/);
	assert.match(wide, /Short tail 结尾/);
	assert.match(wide, /Approve/);
});

test("review scrolls a long plan by keys and wheel while keeping choices visible", () => {
	const plan = Array.from({ length: 60 }, (_, i) => `Line ${i} 中文 🔍`).join("\n") + "\nLAST-LINE-结尾";
	const app = open(plan, 9);
	const draw = () => app.render(40, 9).map(stripTerminalSequences).join("\n");
	assert.match(draw(), /Plan review/);
	assert.match(draw(), /\[Cancel\]/);
	assert.doesNotMatch(draw(), /LAST-LINE/);
	app.press("\x1b[6~");
	assert.match(draw(), /Line/);
	app.press(end);
	const atEnd = draw();
	assert.match(atEnd, /LAST-LINE-结尾/);
	assert.match(atEnd, /\[Cancel\]/);
	app.press(home);
	assert.match(draw(), /Line 0/);
	app.press("\x1b[6~");
	assert.match(draw(), /Line/);
	app.press(pageUp);
	assert.match(draw(), /Line 0/);
	assert.ok(app.wheel(9999, 40, 9)?.handled);
	assert.match(draw(), /LAST-LINE-结尾/);
	assert.ok(app.wheel(-9999, 40, 9)?.handled);
	assert.match(draw(), /Line 0/);
});

test("review requires deliberate choice and maps keys to decisions", () => {
	const cancel = open("# Plan");
	assert.match(cancel.render(60, 20).join("\n"), /\[Cancel\]/);
	cancel.press(enter);
	assert.equal(cancel.result, "cancel");
	cancel.press(enter);
	assert.equal(cancel.calls, 1);

	const revise = open("# Plan");
	revise.press(left, enter);
	assert.equal(revise.result, "revise");

	const approve = open("# Plan");
	approve.press(left, left);
	assert.match(approve.render(60, 20).join("\n"), /\[Approve\]/);
	approve.press(enter);
	assert.equal(approve.result, "approve");

	const tab = open("# Plan");
	tab.press("\t");
	assert.match(tab.render(60, 20).join("\n"), /\[Approve\]/);
	tab.press(right, enter);
	assert.equal(tab.result, "revise");

	const escape = open("# Plan");
	escape.press(left, esc);
	assert.equal(escape.result, "cancel");
	escape.press(left, enter);
	assert.equal(escape.calls, 1);

	const narrow = open("# Plan");
	narrow.press(left, left);
	assert.match(narrow.render(10, 20).join("\n"), /Approve/);
	assert.doesNotMatch(narrow.render(10, 20).join("\n"), /Revise|Cancel/);
});

test("review disposal closes without emitting a decision", () => {
	let called = 0;
	const terminal = { rows: 12, columns: 40 };
	const tui = { terminal, requestRender() {} } as unknown as TUI;
	const screen: ReviewScreen = createReview("# Plan", tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { called++; });
	screen.focused = true;
	screen.dispose();
	assert.deepEqual(screen.render(40), []);
	screen.handleInput?.(enter);
	assert.equal(called, 0);
});
