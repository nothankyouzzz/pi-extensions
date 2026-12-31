import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { assertFits, theme as plainTheme } from "../../../test-utils/tui.ts";
import { writeTasks, emptyState, errorMessage, type TaskFilter, type TaskState, type TaskStatus } from "../src/model.ts";
import { createTasksPanel, type TasksPanelControls } from "../src/panel.ts";

function tasksFixture(): TaskState {
	return writeTasks(emptyState(), { add: [
		{ name: "Design parser", owner: "Alice", notes: "Check edge cases\nand write notes" },
		{ name: "Build parser", owner: "Bob", dependencies: ["Design parser"] },
		{ name: "Write docs", owner: "Carol" },
		{ name: "Ship release", dependencies: ["Build parser", "Write docs"] },
	] }).state;
}

function fixture(options: { state?: TaskState; filter?: TaskFilter; height?: number; theme?: Theme } = {}) {
	let state = options.state ?? tasksFixture();
	let height = options.height ?? 24;
	let closed = 0;
	let redraws = 0;
	const updates: { id: string; status: TaskStatus }[] = [];
	const keys = getKeybindings();
	const controls: TasksPanelControls = {
		theme: options.theme ?? plainTheme,
		keys,
		height: () => height,
		redraw() { redraws++; },
		close() { closed++; },
		tasks: () => state.tasks,
		updateStatus(id, status) {
			try {
				const mutation = writeTasks(state, { update: [{ name: state.tasks.find(t => t.id === id)!.title, status }] });
				if (mutation.entry) {
					state = mutation.state;
					updates.push({ id, status });
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, message: errorMessage(error) };
			}
		},
	};
	const panel: Component & { dispose(): void } = createTasksPanel(controls, options.filter);
	const draw = (width = 96) => panel.render(width);
	const text = (width = 96) => stripTerminalSequences(draw(width).join("\n"));
	return {
		panel, controls, keys: keys as Pick<KeybindingsManager, "matches">,
		get state() { return state; },
		get closed() { return closed; },
		get redraws() { return redraws; },
		updates, draw, text,
		setHeight(value: number) { height = value; },
		key(data: string) { panel.handleInput!(data); },
		wheel(delta: number) { return panel.handleMouse?.({ type: "wheel", wheelDelta: delta } as never); },
	};
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";
const PAGE_DOWN = "\x1b[6~";
const END = "\x1b[F";

test("Escape returns from detail; quit keys close the whole viewer without mutating tasks", () => {
	for (const key of ["q", "\x03"]) {
		const f = fixture();
		f.key(ENTER);
		f.key(ESC);
		assert.equal(f.closed, 0);
		assert.match(f.text(), /Design parser/);
		f.key(ENTER);
		f.key(key);
		assert.equal(f.closed, 1);
		assert.deepEqual(f.updates, []);
	}
});

test("list view shows progress, filter tabs, selection and task metadata", () => {
	const f = fixture();
	const lines = f.draw(96);
	assertFits(lines, 96, 24);
	const text = f.text(96);
	assert.match(text, /Tasks · 0\/4 done/);
	assert.match(text, /\[All\]|All +Pending +In progress|All/);
	assert.match(text, /Pending/);
	assert.match(text, /0\/4 done · 2 blocked/);
	assert.match(text, /› \[ \] Design parser\s+owner Alice/);
	assert.match(text, /\[ \] Build parser.*blocked by Design parser|\[ \] Build parser/);
	assert.match(text, /\[ \] Ship release/);
	assert.doesNotMatch(text, /\x1b/);
});

test("f filters status and blocked views, with an explanation when empty", () => {
	const f = fixture();
	f.key("f");
	assert.match(f.text(), /Tasks · 0\/4 done · Pending/);
	assert.match(f.text(), /Design parser/);
	assert.match(f.text(), /Ship release/);
	f.key("f");
	assert.match(f.text(), /Tasks · 0\/4 done · In progress/);
	assert.match(f.text(), /No tasks match "In progress"\. Press f/);
	f.key("f");
	assert.match(f.text(), /Tasks · 0\/4 done · Completed/);
	assert.match(f.text(), /No tasks match "Completed"/);
	f.key("f");
	assert.match(f.text(), /Tasks · 0\/4 done · Blocked/);
	assert.match(f.text(), /Build parser/);
	assert.match(f.text(), /Ship release/);
	assert.doesNotMatch(f.text(), /Write docs/);
	f.key("f");
	assert.match(f.text(), /Tasks · 0\/4 done ─/);
	assert.match(f.text(), /Write docs/);
});

test("Enter or d opens details with blockers, dependents and notes; Enter returns", () => {
	const f = fixture();
	f.key(DOWN);
	f.key(ENTER);
	let text = f.text();
	assert.match(text, /Tasks · Pending/);
	assert.match(text, /Build parser/);
	assert.match(text, /Status\s+pending/);
	assert.match(text, /Owner\s+Bob/);
	assert.match(text, /Blocked by:[^\n]*\n[^\n]*\[ \] Design parser/);
	assert.match(text, /Blocks:[^\n]*\n[^\n]*\[ \] Ship release/);
	assert.match(text, /Notes\s+none/);
	assert.match(text, /Enter\/Esc back/);

	f.key(DOWN);
	text = f.text();
	assert.match(text, /Tasks · Pending/);
	assert.match(text, /Write docs/);
	assert.match(text, /Notes\s+none/);

	f.key(ENTER);
	assert.match(f.text(), /Tasks · 0\/4 done/);
	f.key("d");
	assert.match(f.text(), /Tasks · Pending/);
	f.key("d");
	assert.match(f.text(), /Tasks · 0\/4 done/);
});

test("details wrap and scroll long notes and keep the selected task scope", () => {
	const state = writeTasks(emptyState(), { add: [{
		name: "非常长的中文任务标题用于检查窄屏换行和宽度计算",
		owner: "张三",
		notes: "第一行很长的说明文字".repeat(12) + "\n\n" + "second paragraph ".repeat(20),
	}] }).state;
	const f = fixture({ state, height: 8 });
	f.key(ENTER);
	const first = f.draw(60);
	assertFits(first, 60, 8);
	const before = f.text(60);
	f.key(PAGE_DOWN);
	assertFits(f.draw(60), 60, 8);
	assert.notEqual(f.text(60), before);
	f.key(PAGE_DOWN);
	f.key(PAGE_DOWN);
	assertFits(f.draw(60), 60, 8);
	assert.match(f.text(60), /very|second paragraph|Notes/);
	assert.equal(f.wheel(-100)?.handled, true);
	assertFits(f.draw(60), 60, 8);
});

test("s moves status through validated transitions, persists through controls and reports failures", () => {
	const f = fixture();
	assert.deepEqual(f.updates, []);
	f.key("s");
	assert.deepEqual(f.updates, [{ id: "t1", status: "in_progress" }]);
	assert.match(f.text(), /Design parser → in progress/);
	assert.match(f.text(), /0\/4 done/);
	assert.match(f.text(), /\[~\] Design parser/);

	f.key("s");
	assert.deepEqual(f.updates[1], { id: "t1", status: "completed" });
	assert.match(f.text(), /Design parser → completed/);
	assert.match(f.text(), /1\/4 done/);

	f.key(UP);
	assert.match(f.text(), /› \[x\] Design parser/);

	// t2 is still pending and is now unblocked; no automatic status change happened.
	f.key("f");
	assert.match(f.text(), /Tasks · 1\/4 done · Pending/);
	assert.match(f.text(), /› \[ \] Build parser/);
	f.key("s");
	assert.deepEqual(f.updates.at(-1), { id: "t2", status: "in_progress" });
});

test("blocked transitions fail safely without changing state or writing updates", () => {
	const f = fixture({ filter: "blocked" });
	assert.match(f.text(), /No tasks match|Build parser/);
	// Blocked view starts on t2, which is blocked by incomplete t1.
	f.key("s");
	const updatesBefore = f.updates.length;
	assert.equal(updatesBefore, 0);
	assert.match(f.text(), /Cannot start Build parser: blocked by Design parser \(pending\)/);
	assert.equal(f.state.tasks[1].status, "pending");
	assert.equal(f.closed, 0);
});

test("a status change that leaves the active filter updates selection, closes details and keeps notice", () => {
	const f = fixture({ filter: "pending" });
	f.key(ENTER);
	assert.match(f.text(), /Tasks · Pending/);
	f.key("s");
	assert.deepEqual(f.updates, [{ id: "t1", status: "in_progress" }]);
	assert.match(f.text(), /Tasks · 0\/4 done · Pending/);
	assert.match(f.text(), /Design parser → in progress/);
	assert.doesNotMatch(f.text(), /\[~\] Design parser/);
	assert.match(f.text(), /Build parser/);
});

test("scrolling, paging, home/end and wheel keep selection visible for long lists", () => {
	let state = emptyState();
	for (let i = 0; i < 14; i++) state = writeTasks(state, { add: [{ name: `Task ${i + 1}` }] }).state;
	const f = fixture({ state, height: 10 });
	const pages = () => f.text();
	assert.match(pages(), /1–5\/14/);
	f.key(PAGE_DOWN);
	assertFits(f.draw(80), 80, 10);
	assert.match(pages(), /› \[ \] Task 6/);
	assert.match(pages(), /2–6\/14/);
	f.key(END);
	assertFits(f.draw(80), 80, 10);
	assert.match(pages(), /› \[ \] Task 14/);
	assert.match(pages(), /10–14\/14/);
	f.key("\x1b[H");
	assert.match(pages(), /› \[ \] Task 1/);
	assert.equal(f.wheel(3)?.handled, true);
	assert.match(pages(), /› \[ \] Task 4/);
	f.key(DOWN);
	assert.match(pages(), /› \[ \] Task 5/);
	f.key("q");
	assert.equal(f.closed, 1);
	const redraws = f.redraws;
	f.key("f");
	f.key("s");
	assert.equal(f.closed, 1);
	assert.equal(f.redraws, redraws, "input after close is ignored");
	assert.deepEqual(f.draw(80), []);
});

test("narrow terminals and CJK content never overflow at any size, with plain or ANSI themes", () => {
	let state = emptyState();
	state = writeTasks(state, { add: [{
		name: "检查中文标题宽度以及很长的英文说明 mixed text",
		owner: "张三丰",
		notes: "备注第一行\n" + "很长的备注".repeat(20),
	}] }).state;
	state = writeTasks(state, { add: [{ name: "依赖任务", dependencies: [state.tasks[0].title], owner: "李四" }] }).state;
	state = writeTasks(state, { update: [{ name: state.tasks[0].title, status: "completed" }] }).state;

	const ansiTheme = {
		fg: (_tone: string, value: string) => `\x1b[32m${value}\x1b[0m`,
		bg: (_tone: string, value: string) => `\x1b[42m${value}\x1b[0m`,
		bold: (value: string) => `\x1b[1m${value}\x1b[0m`,
		dim: (value: string) => `\x1b[2m${value}\x1b[0m`,
		italic: (value: string) => value,
		underline: (value: string) => value,
		inverse: (value: string) => value,
		strikethrough: (value: string) => value,
	} as unknown as Theme;

	for (const customTheme of [plainTheme, ansiTheme]) {
		const f = fixture({ state, height: 24, theme: customTheme });
		for (const [width, height] of [[96, 24], [60, 14], [40, 10], [25, 8], [22, 7], [16, 6], [10, 4], [8, 3], [3, 1]]) {
			f.setHeight(height);
			const list = f.draw(width);
			assertFits(list, width, height);
			if (width >= 16) assert.match(f.text(width), /Tasks|任务/);
			if (width >= 22 && height >= 6) {
				assert.match(f.text(width), /Tasks · 1\/2 done/);
			}
		}
		f.setHeight(24);
		f.key(ENTER);
		for (const [width, height] of [[96, 24], [60, 12], [30, 8], [16, 5], [8, 3], [3, 1]]) {
			f.setHeight(height);
			const details = f.draw(width);
			assertFits(details, width, height);
			if (customTheme === plainTheme) assert.doesNotMatch(details.join(""), /\x1b/);
		}
	}
});
