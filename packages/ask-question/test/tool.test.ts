import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	type Component, CURSOR_MARKER, type Focusable, KeybindingsManager, stripTerminalSequences,
	TUI_KEYBINDINGS, type TUI, type TuiMouseEvent, visibleWidth,
} from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { watchActivity, type Activity } from "@nothankyouzzz/pi-contracts/activity";
import askQuestion, { type AskQuestionInput, tool } from "../src/index.ts";
import { prepare } from "../src/questions.ts";

type Question = AskQuestionInput["questions"][number];
const format: Question = {
	id: "format", header: "Format", question: "How should I present it?",
	options: [{ label: "Table (recommended)" }, { label: "List", description: "Easy to read on a phone" }],
};
const files: Question = {
	header: "Files", question: "What should be included?", multi_select: true,
	options: [{ label: "Source" }, { label: "Tests" }],
};
const enter = "\r", esc = "\x1b", down = "\x1b[B", up = "\x1b[A", home = "\x1b[H", end = "\x1b[F";
const nextPage = "\x1b[6~", previousPage = "\x1b[5~";

test("an actual question publishes one generic attention signal and clears it on abort", async () => {
	const events = createEventBus();
	const activity: Activity[] = [];
	watchActivity({ events }, item => activity.push(item));
	let registered!: typeof tool;
	askQuestion({ events, registerTool(value: typeof tool) { registered = value; }, on() {} } as unknown as ExtensionAPI);
	const controller = new AbortController();
	const question = open([format], controller, registered);
	assert.deepEqual(activity.map(e => e.state), ["waiting"]);
	assert.doesNotMatch(JSON.stringify(activity), /How should|Table|List/);
	controller.abort();
	await question.result;
	assert.deepEqual(activity.map(e => e.state), ["waiting", "removed"]);
	assert.equal(activity[0].id, activity[1].id);
});

// Only the surrounding Pi session is a stub. Drive the extension via the registered
// tool signature and the public component interface with Pi's real keybindings.
function open(questions: Question[], controller = new AbortController(), registered = tool) {
	const terminal = { rows: 24 };
	const tui = { terminal, requestRender() {} } as TUI;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let screen: Component & Focusable & { dispose?(): void };
	let completions = 0;
	const ui = {
		custom(factory: Parameters<ExtensionToolContext["ui"]["custom"]>[0], options: { overlay: boolean }) {
			assert.ok(options.overlay);
			return new Promise(resolve => {
				screen = factory(tui, theme, keys as Parameters<typeof factory>[2], value => {
					completions++;
					screen.dispose?.();
					resolve(value);
				}) as typeof screen;
				screen.focused = true;
			});
		},
	};
	const ctx = { ui, mode: "tui", hasUI: true } as unknown as ExtensionToolContext;
	const result = registered.execute("test", { questions }, controller.signal, undefined, ctx);
	function render(width = 80, height = 24) {
		terminal.rows = height;
		const lines = screen.render(width);
		assertFits(lines, width, height);
		return lines;
	}
	function mouse(type: "click" | "wheel", x: number, y: number, width: number, wheelDelta?: number) {
		const event: TuiMouseEvent = {
			type, button: type === "click" ? "left" : "none", x, y, screenX: x, screenY: y, width,
			height: terminal.rows, shift: false, alt: false, ctrl: false, wheelDelta,
		};
		return screen.handleMouse?.(event);
	}
	return {
		controller, keys, result, render,
		get screen() { return screen; },
		get completions() { return completions; },
		press(...data: string[]) { for (const input of data) screen.handleInput?.(input); },
		click(text: string, width = 80, height = 24) {
			const lines = render(width, height).map(stripTerminalSequences);
			const y = lines.findIndex(line => line.includes(text));
			assert.notEqual(y, -1, `${text} was not visible:\n${lines.join("\n")}`);
			const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(text)));
			assert.ok(mouse("click", x, y, width)?.handled);
		},
		wheel(delta: number, width: number) { assert.ok(mouse("wheel", 1, 1, width, delta)?.handled); },
	};
}

test("questions reserve user IDs before resolving duplicate, blank and missing IDs", () => {
	const ids = ["", "q1", "q1", "q3", "  ", undefined];
	const input = { questions: ids.map(id => ({ ...format, id })) };
	assert.deepEqual(prepare(input).map(q => q.id), ["q1-2", "q1", "q3-2", "q3", "q5", "q6"]);
	assert.deepEqual(input.questions.map(q => q.id), ids);
});

test("malformed and empty data fail before opening a dialog", async () => {
	for (const questions of [
		[], [null], [{ ...format, question: " \t" }], [{ ...format, question: "\x1b[35m" }],
		[{ ...format, options: [{ label: "one" }] }], [{ ...format, options: [{ label: "one" }, { label: " " }] }],
		[{ ...format, options: [{ label: "same" }, { label: " same" }] }], [{ ...format, multi_select: "yes" }],
	]) {
		const app = open(questions as Question[]);
		await assert.rejects(app.result, /ask_question|question must|option labels/);
		assert.equal(app.screen, undefined);
	}
});

test("outside a live terminal the prompt is plain text, never an implicit answer", async () => {
	for (const mode of ["rpc", "json", "print", "tui"]) {
		const ctx = { mode, hasUI: mode === "rpc" } as ExtensionToolContext;
		const result = await tool.execute("test", { questions: [format, files] }, undefined, undefined, ctx);
		assert.deepEqual(result.details, { status: "unanswered", answers: [] });
		assert.ok(Value.Check(tool.outputSchema!, result.structuredContent));
		const text = result.content[0];
		assert.equal(text.type, "text");
		assert.match(text.text, /How should I present it\?[\s\S]*Table \(recommended\)[\s\S]*Easy to read/);
		assert.match(text.text, /q2: What should be included\? \(pick one or more/);
	}
});

test("single choice honors host bindings, allow_custom and the original label", async () => {
	const app = open([{ ...format, allow_custom: false }]);
	assert.doesNotMatch(app.render().join("\n"), /Write an answer/);
	app.keys.setUserBindings({ "tui.select.confirm": "x", "tui.select.down": "d" });
	app.press("d", enter);
	assert.equal(app.completions, 0);
	assert.match(app.render().join("\n"), /› List/);
	app.press("x");
	const result = await app.result;
	assert.deepEqual(result.details, {
		status: "answered", answers: [{ id: "format", question: format.question, selected: ["List"], custom: null }],
	});
	assert.deepEqual(result.structuredContent, result.details);
	assert.ok(Value.Check(tool.outputSchema!, result.structuredContent));
	assert.deepEqual(result.content, [{ type: "text", text: "format: List" }]);
	assert.equal(getEventListeners(app.controller.signal, "abort").length, 0);
});

test("review blocks skipped questions, supports undo and back, and sends in question order", async () => {
	const app = open([format, files]);
	app.press("\t", enter);
	assert.match(app.render().join("\n"), /choose at least one/);
	app.press(down, " ", up, " ", enter);
	assert.match(app.render().join("\n"), /Answer remaining questions \(1\)/);
	app.press(enter, down, enter);
	assert.match(app.render().join("\n"), /Send answers/);
	app.press("u");
	assert.match(app.render().join("\n"), /› List/);
	app.press(up, enter, "\x7f");
	assert.match(app.render().join("\n"), /\[x\] Tests/);
	app.press(down, " ", enter, enter);
	const result = await app.result;
	assert.deepEqual(result.details.answers.map(a => a.selected), [["Table (recommended)"], ["Source"]]);
});

test("Pi Input keeps the IME cursor visible, receives ordinary typing and handles abandoned drafts", async () => {
	const app = open([files]);
	app.press(" ", down, down, enter, "  ", enter);
	assert.match(app.render().join("\n"), /Type an answer/);
	app.press("discard", esc, enter, "jk", "你好世界", "\x1b[D", " ");
	for (const width of [1, 2, 4, 5, 9, 15, 16, 20, 40, 80]) {
		for (const height of [1, 2, 5, 7, 9, 15]) assert.ok(app.render(width, height).join("").includes(CURSOR_MARKER));
	}
	assert.equal(app.render(), app.render());
	app.screen.focused = false;
	assert.ok(!app.render().join("").includes(CURSOR_MARKER));
	const previous = app.render();
	app.screen.invalidate();
	assert.notEqual(previous, app.render());
	app.press(enter);
	const result = await app.result;
	assert.deepEqual(result.details.answers[0], { id: "q1", question: files.question, selected: ["Source"], custom: "jk你好世 界" });
});

test("review allows removing a custom addition without losing checked options", async () => {
	const app = open([files, format]);
	app.press(" ", down, down, enter, "extra", enter, enter);
	assert.match(app.render().join("\n"), /Source, Other: extra/);
	app.press(down, enter, " ", up, enter);
	assert.doesNotMatch(app.render().join("\n"), /extra/);
	app.press(enter);
	const [reply] = (await app.result).details.answers;
	assert.deepEqual(reply.selected, ["Source"]);
	assert.equal(reply.custom, null);
});

test("a click anywhere on a choice or review row acts on the rendered item; tabs also work", async () => {
	const app = open([{ ...format, header: "样式" }, files]);
	app.click("Files");
	app.click("Source");
	app.click("Tests");
	app.click("Continue");
	app.click("样式");
	app.click("Easy to read");
	app.click("format:");
	app.click("Table");
	app.click("Send answers");
	const result = await app.result;
	assert.deepEqual(result.details.answers.map(a => a.selected), [["Table (recommended)"], ["Source", "Tests"]]);
});

test("wrapped prompts, long descriptions and lists support page keys, wheel, resize and click", async () => {
	const options = Array.from({ length: 30 }, (_, i) => ({ label: `Item ${i}`, description: "参考📖".repeat(18) }));
	const app = open([{ question: "请挑选🔍".repeat(30), options, allow_custom: false }]);
	assert.match(app.render(20, 8).join(""), /请挑选/);
	app.press(down);
	assert.match(app.render(20, 8).join(""), /› Item 0/);
	app.press(nextPage);
	assert.match(app.render(20, 8).join(""), /参考/);
	app.wheel(9999, 20);
	assert.match(app.render(20, 8).join(""), /› 参考/);
	app.press(previousPage);
	app.render(20, 8);
	app.wheel(-9999, 20);
	assert.match(app.render(20, 8).join(""), /请挑选/);
	app.press(end);
	for (const [width, height] of [[15, 4], [16, 7], [24, 10], [88, 8]]) {
		assert.match(app.render(width, height).join(""), /› Item 29/);
	}
	app.click("参考", 22, 8);
	assert.deepEqual((await app.result).details.answers[0].selected, ["Item 29"]);
});

test("long option preview shows complete CJK labels and descriptions across narrow and tall sizes", async () => {
	const label = `长标签${"选项".repeat(30)}【标签结尾】`;
	const description = `说明${"描述".repeat(50)}【描述结尾】`;
	const flat = (lines: readonly string[]) => stripTerminalSequences(lines.join("")).replace(/[│╭╮╰╯─\s]/g, "");
	const app = open([{
		question: "请选择？", allow_custom: false,
		options: [{ label: "短选项", description: "轻量" }, { label, description }],
	}]);
	app.render(80, 24);
	assert.match(stripTerminalSequences(app.render(80, 24).join("\n")), /p preview/);
	app.press(down);
	assert.match(stripTerminalSequences(app.render(20, 10).join("\n")), /› 长标签/);
	app.press("p");
	for (const width of [1, 2, 4, 8, 15, 16, 20, 40, 80]) {
		for (const height of [1, 2, 4, 6, 7, 10, 24]) assert.ok(app.render(width, height).length <= height);
	}
	const tall = stripTerminalSequences(app.render(80, 24).join("\n"));
	assert.match(tall, /Preview · q1/);
	assert.match(tall, /长标签/);
	assert.match(tall, /标签结尾/);
	assert.match(tall, /说明/);
	assert.match(tall, /描述结尾/);
	const narrow = flat(app.render(20, 10));
	assert.match(narrow, /长标签/);
	assert.doesNotMatch(narrow, /描述结尾/);
	app.press(end);
	assert.match(flat(app.render(20, 10)), /描述结尾/);
	app.press(home);
	const top = flat(app.render(20, 10));
	assert.match(top, /长标签/);
	app.press(nextPage);
	assert.notEqual(flat(app.render(20, 10)), top);
	app.press(previousPage);
	app.wheel(9999, 20);
	assert.match(flat(app.render(20, 10)), /描述结尾/);
	app.wheel(-9999, 20);
	assert.match(flat(app.render(20, 10)), /长标签/);
	app.press(esc);
	assert.match(stripTerminalSequences(app.render(20, 10).join("\n")), /› 长标签/);
	app.press(enter);
	assert.deepEqual((await app.result).details.answers[0].selected, [label]);
});

test("preview returns on Escape without changing choices or drafts and leaves typing intact", async () => {
	const app = open([files, format]);
	app.press(" ", down, "p");
	assert.match(stripTerminalSequences(app.render().join("\n")), /Preview · Files/);
	app.press(" ", enter, "u");
	assert.match(stripTerminalSequences(app.render().join("\n")), /Preview · Files/);
	app.press(esc);
	assert.equal(app.completions, 0);
	const back = stripTerminalSequences(app.render().join("\n"));
	assert.match(back, /\[x\] Source/);
	assert.match(back, /› \[ \] Tests/);
	app.press(" ");
	assert.match(stripTerminalSequences(app.render().join("\n")), /\[x\] Tests/);
	app.press("u");
	assert.doesNotMatch(stripTerminalSequences(app.render().join("\n")), /\[x\] Tests/);
	app.press("\t", "p");
	assert.match(stripTerminalSequences(app.render().join("\n")), /Preview · Format/);
	app.press(esc, esc);
	assert.deepEqual((await app.result).details, { status: "cancelled", answers: [] });

	const typing = open([format]);
	typing.press(end, enter, "plan p");
	assert.doesNotMatch(stripTerminalSequences(typing.render().join("\n")), /Preview/);
	assert.match(stripTerminalSequences(typing.render().join("\n")), /plan p/);
	typing.press(esc, up, "p");
	assert.match(stripTerminalSequences(typing.render(80, 24).join("\n")), /Preview · Format/);
	typing.press(esc, enter);
	assert.deepEqual((await typing.result).details.answers[0], {
		id: "format", question: format.question, selected: ["List"], custom: null,
	});
});

test("escape and abort settle once, remove listeners and discard all partial answers", async () => {
	for (const cancel of ["before", "during", "escape"]) {
		const controller = new AbortController();
		if (cancel === "before") controller.abort();
		const app = open([format, files], controller);
		if (cancel === "before") assert.equal(app.screen, undefined);
		else {
			app.press(enter, " ", down, down, enter, "private draft");
			assert.equal(getEventListeners(controller.signal, "abort").length, 1);
			if (cancel === "during") controller.abort();
			else app.press(esc, esc);
			app.press(enter, esc);
			assert.equal(app.completions, 1);
		}
		const result = await app.result;
		assert.deepEqual(result.details, { status: "cancelled", answers: [] });
		assert.doesNotMatch(JSON.stringify(result), /private draft|Table|Source/);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	}
});

test("tool rows stay compact with partial arguments, hostile controls and pasted text", async () => {
	const app = open([{ ...format, question: "Test\x1b[2J me?" }]);
	app.press(end, enter, "\x1b[200~长文本\x1b]3;hidden\x07test\x1b[201~");
	assert.doesNotMatch(app.render().join(""), /hidden|\x1b\[2J/);
	app.press(enter);
	const result = await app.result;
	assert.equal(result.details.answers[0].custom, "长文本test");
	const ctx = {} as Parameters<NonNullable<typeof tool.renderCall>>[2];
	const call = tool.renderCall!({} as AskQuestionInput, theme, ctx);
	const response = tool.renderResult!(result, { expanded: false, isPartial: false }, theme, ctx);
	const expanded = tool.renderResult!(result, { expanded: true, isPartial: false }, theme, ctx);
	for (const width of [0, 1, 2, 5, 10, 20, 80]) {
		assertFits(call.render(width), width, 1);
		assertFits(response.render(width), width, 1);
		assertFits(expanded.render(width), width);
	}
});

test("large replies keep a complete structured value but bound model text at a UTF-8 boundary", async () => {
	const app = open([format]);
	const text = "回答".repeat(10_000);
	app.press(end, enter, `\x1b[200~${text}\x1b[201~`, enter);
	const result = await app.result;
	assert.equal(result.details.answers[0].custom, text);
	const summary = result.content[0];
	assert.equal(summary.type, "text");
	assert.match(summary.text, /Text truncated/);
	assert.doesNotMatch(summary.text, /\uFFFD/);
	assert.ok(Buffer.byteLength(summary.text) <= 50 * 1024);
});
