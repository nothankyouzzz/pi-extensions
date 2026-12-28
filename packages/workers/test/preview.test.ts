import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { conversation, type Conversation, type PreviewAction } from "../dist/preview.js";
import { Transcript } from "../dist/transcript.js";

initTheme("dark");

function fixture(height = 38) {
	const transcript = new Transcript();
	const task = { role: "user", content: "Worker instruction:\nCheck **the project**" };
	transcript.message(task, "");
	let current: Conversation | undefined = {
		title: "Subagent · reviewer", model: "fixture/one", state: "working", text: "", cwd: "/project", transcript,
	};
	const view = current;
	let listener: (() => void) | undefined;
	const sent: string[] = [], actions: PreviewAction[] = [];
	const terminal = { rows: height, columns: 92 };
	const ui = conversation({
		current: () => current,
		subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
		message: { label: "Message reviewer", async send(text) { sent.push(text); } },
	}, {
		theme, keys: getKeybindings(), expanded: false, done: action => actions.push(action),
		tui: { terminal, requestRender() {} } as unknown as TUI,
	});
	const draw = () => ui.render(terminal.columns).map(stripTerminalSequences).join("\n");
	return {
		transcript, ui, draw, terminal, view, sent, actions,
		lost() { current = undefined; listener?.(); }, listening: () => !!listener,
	};
}

test("a full viewport renders Pi user markdown, a changing tool and a live answer in sequence", () => {
	const { ui, view, draw, terminal, transcript } = fixture();
	const call = { toolName: "bash", toolCallId: "test" };
	transcript.tool({ ...call, type: "tool_execution_start", args: { command: "echo hello", token: "hidden" } }, "bash");
	assert.match(draw(), /\$ echo hello/);
	transcript.tool({ ...call, type: "tool_execution_update", partialResult: {
		content: [{ type: "text", text: "in progress" }],
	} }, "bash");
	assert.match(draw(), /in progress/);
	const text = Array.from({ length: 10 }, (_, i) => "Line " + i).join("\n");
	transcript.tool({ ...call, type: "tool_execution_end", durationMs: 200, result: {
		content: [{ type: "text", text }, { type: "image", data: "hidden" }], details: { key: "hidden" },
	} }, "bash");
	transcript.streaming = true;
	view.text = "### First draft";
	assert.match(draw(), /First draft/);
	assert.doesNotMatch(draw(), /Line 0|in progress/);
	ui.handleInput("\x0f");
	assert.match(draw(), /Line 0/);
	view.text = "## Final result";
	transcript.message({ role: "assistant", thinkingLevel: "low" }, view.text);
	const result = draw();
	assert.match(result, /Check the project[^]*\$ echo hello[^]*Line 9[^]*Final result[^]*fixture\/one · low/);
	assert.equal(result.split("Final result").length, 2);
	assert.doesNotMatch(result, /First draft|###|\*\*|Worker instruction|hidden|Recent activity|Latest reply|[╭╮╰╯│]/);
	assert.equal(ui.render(92).length, terminal.rows);
	assert.ok(ui.render(92).some(row => /\x1b\[/.test(row)), "native renderer styling");
	assert.deepEqual(transcript.entries.map(item => item.kind), ["user", "tool", "assistant"]);
	ui.dispose();
});

test("resizing, scrolling, wheel, follow mode, disappearance and disposal", () => {
	const { ui, draw, terminal, transcript, lost, listening, actions } = fixture(10);
	for (let i = 0; i < 30; i++) transcript.message({ role: "assistant" }, "Answer " + i + " 中文 ⚡");
	assert.match(draw(), /Answer 29/);
	ui.handleMouse({ type: "wheel", wheelDelta: -10 } as TuiMouseEvent);
	assert.doesNotMatch(draw(), /Answer 29/);
	ui.handleInput("\x1b[H");
	const top = draw();
	assert.match(top, /Check the project/);
	transcript.message({ role: "assistant" }, "Newest item");
	assert.doesNotMatch(draw(), /Newest item/);
	ui.handleInput("\x1b[F");
	assert.match(draw(), /Newest item/);
	for (const height of [1, 4, 7, 12, 46]) {
		terminal.rows = height;
		for (const width of [1, 4, 9, 17, 26, 48, 96]) {
			ui.invalidate();
			const frame = ui.render(width);
			assert.equal(frame.length, height);
			assertFits(frame, width, height);
		}
	}
	assert.ok(listening());
	lost();
	ui.handleInput("q");
	assert.deepEqual(actions, ["back"]);
	assert.ok(!listening());
});

test("the optional native editor owns text shortcuts and never sends cancelled drafts", async () => {
	const { ui, draw, sent, actions, listening } = fixture();
	ui.focused = true;
	ui.handleInput("m");
	ui.handleInput("q");
	ui.handleInput("x");
	assert.match(draw(), /Message reviewer/);
	ui.handleInput("\x1b");
	assert.deepEqual(sent, []);
	ui.handleInput("m");
	ui.handleInput("猫");
	ui.handleInput("猫");
	ui.handleInput("\r");
	await Promise.resolve();
	assert.deepEqual(sent, ["猫猫"]);
	assert.deepEqual(actions, []);
	ui.handleInput("\x1b");
	assert.deepEqual(actions, ["back"]);
	assert.ok(!listening());
});

test("bounded history excludes private blocks, terminal escapes and edits; parallel tools update in place", () => {
	const log = new Transcript();
	log.message({ role: "system", content: "hidden" }, "");
	log.message({ role: "user", content: [{ type: "text", text: "ok\x1b[2J" }, { type: "image", data: "hidden" }] }, "");
	for (const id of ["1", "2"]) {
		log.tool({ type: "tool_execution_start", toolCallId: id, args: { path: "x", edits: [{ newText: "hidden" }] } }, "edit");
	}
	for (const id of ["2", "1"]) log.tool({ type: "tool_execution_end", toolCallId: id, result: {
		content: [{ type: "text", text: id }], details: { secret: "hidden" },
	} }, "edit");
	assert.deepEqual(log.entries.map(item => item.kind === "tool" ? item.output : item.text), ["ok", "1", "2"]);
	assert.doesNotMatch(JSON.stringify(log), /hidden|\\u001b/);
	for (let i = 0; i < 200; i++) log.message({ role: "assistant" }, "x".repeat(36_000));
	assert.ok(log.dropped > 0);
	assert.ok(log.entries.length * 24000 <= 192000);
});
