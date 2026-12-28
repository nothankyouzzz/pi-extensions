import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { chat } from "../src/chat.ts";
import type { Reply, Thread } from "../src/thread.ts";

initTheme("dark");
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(initial = "") {
	const requests: { q: string; signal: AbortSignal; delta(text: string): void; resolve(v: Reply): void; reject(e: Error): void }[] = [];
	const thread: Thread = {
		model: "provider/model", parent: { count: 10, clipped: false },
		ask(q, signal, delta) {
			return new Promise((resolve, reject) => requests.push({ q, signal, delta, resolve, reject }));
		},
	};
	const parent = new AbortController();
	const closed: (string | undefined)[] = [], copied: string[] = [];
	const terminal = { rows: 35, columns: 96 };
	const screen = chat(thread, initial, {
		tui: { terminal, requestRender() {} } as unknown as TUI,
		theme, signal: parent.signal, done: value => closed.push(value), copy: async value => { copied.push(value); },
	});
	screen.focused = true;
	const key = (s: string) => screen.handleInput(s);
	const type = (text: string) => key("\x1b[200~" + text + "\x1b[201~");
	const rows = () => screen.render(terminal.columns);
	const draw = () => rows().map(stripTerminalSequences).join("\n");
	const finish = async (text: string) => { requests.at(-1)!.resolve({ text, limited: false }); await flush(); };
	return { requests, parent, closed, copied, terminal, screen, key, type, rows, draw, finish };
}

test("permanent editor owns ordinary letters and multiline input; live markdown keeps the next draft", async () => {
	const f = fixture();
	assert.equal(f.requests.length, 0);
	assert.ok(f.rows().some(l => l.includes(CURSOR_MARKER)));
	for (const c of "cfjkq") f.key(c);
	f.key("\n");
	f.type("中文问题 🐈");
	f.key("\r");
	assert.equal(f.requests[0].q, "cfjkq\n中文问题 🐈");
	f.requests[0].delta("**he");
	assert.match(f.draw(), /he/);
	f.requests[0].delta("llo**");
	assert.match(f.draw(), /hello/);
	f.type("next");
	f.key("\r");
	assert.equal(f.requests.length, 1);
	await f.finish("**hello**");
	assert.match(f.draw(), /next/);
	f.key("\r");
	assert.equal(f.requests[1].q, "next");
	await f.finish("second");
	assert.match(f.draw(), /Answer 2\/2/);
	f.key("\t");
	assert.match(f.draw(), /Answer 1\/2/);
	f.key("\x1bc");
	await flush();
	assert.deepEqual(f.copied, ["**hello**"]);
	assert.match(f.draw(), /Copied/);
	f.key("\x1b[13;5u");
	f.key("\x1b");
	assert.deepEqual(f.closed, ["**hello**"]);
});

test("cancel protects the next draft, ignores late output, and keeps previous answers selectable", async () => {
	const f = fixture("first");
	await f.finish("first answer");
	f.type("old");
	f.key("\r");
	f.requests[1].delta("partial");
	f.type("new");
	f.key("\x1b");
	assert.ok(f.requests[1].signal.aborted);
	assert.match(f.draw(), /new/);
	assert.doesNotMatch(f.draw(), /partial/);
	f.key("\r");
	f.requests[1].delta("late");
	f.requests[1].resolve({ text: "late", limited: false });
	await f.finish("new answer");
	assert.doesNotMatch(f.draw(), /late/);
	const row = f.rows().map(stripTerminalSequences).findIndex(s => s.includes("first answer"));
	assert.ok(f.screen.handleMouse({ type: "click", x: 8, y: row, button: "left" } as TuiMouseEvent)?.handled);
	f.key("\x1bi");
	assert.deepEqual(f.closed, ["first answer"]);
});

test("failed requests restore input; cancellation and disposal close once and abort requests", async () => {
	const f = fixture("retry this");
	f.requests[0].reject(new Error("not available\n\x1b[2Jretry"));
	await flush();
	assert.match(f.draw(), /not available retry/);
	f.key("\r");
	assert.equal(f.requests[1].q, "retry this");
	f.parent.abort();
	assert.ok(f.requests[1].signal.aborted);
	f.screen.dispose();
	assert.deepEqual(f.closed, [undefined]);
	assert.deepEqual(f.rows(), []);
});

test("scrolling pauses follow mode, End resumes it; resize stays inside the overlay even while typing", async () => {
	const f = fixture("long");
	const long = Array.from({ length: 60 }, (_, i) => "Line " + i + " 中文 ⚡").join("\n");
	f.requests[0].delta(long);
	assert.match(f.draw(), /Line 59/);
	f.screen.handleMouse({ type: "wheel", wheelDelta: -8 } as TuiMouseEvent);
	assert.doesNotMatch(f.draw(), /Line 59/);
	await f.finish(long + "\nNewest");
	assert.doesNotMatch(f.draw(), /Newest/);
	f.key("\x1b[H");
	assert.match(f.draw(), /Line 0/);
	f.key("\x1b[6~");
	assert.doesNotMatch(f.draw(), /Line 0/);
	f.key("\x1b[F");
	assert.match(f.draw(), /Newest/);
	f.type("长长的输入 🐈\n".repeat(7));
	for (const rows of [3, 5, 9, 12, 14, 21, 48]) {
		f.terminal.rows = rows;
		for (const width of [1, 4, 12, 24, 25, 28, 30, 55, 62, 80, 96]) {
			f.terminal.columns = width;
			f.screen.invalidate();
			const frame = f.rows();
			assertFits(frame, width, rows - 2);
			if (width >= 12) assert.ok(frame.some(line => line.includes(CURSOR_MARKER)), "missing cursor at " + width + "x" + rows);
		}
	}
	f.key("\x1b");
	assert.deepEqual(f.closed, [undefined]);
});
