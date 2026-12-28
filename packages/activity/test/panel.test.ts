import assert from "node:assert/strict";
import test from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { activityPanel } from "../src/panel.ts";
import { ActivityStore } from "../src/store.ts";

test("activity overlay fits narrow and wide terminals with CJK labels and stays live after dispose", () => {
	const store = new ActivityStore();
	store.record({
		source: "tasks", id: "a", label: "检查 🔧 中文任务", state: "waiting",
		detail: "第一行\x1b[2J 第二行",
	});
	store.record({ source: "jobs", id: "b", label: "Build 构建", state: "failed" });
	let draws = 0;
	let closes = 0;
	let height = 12;
	const view = activityPanel({
		store, theme, height: () => height,
		keys: { matches: (data, binding) => data === binding },
		redraw: () => { draws++; },
		done: () => { closes++; },
	});
	for (const width of [0, 1, 7, 8, 10, 24, 43, 96]) {
		for (height = 3; height <= 28; height += 9) {
			const lines = view.render(width);
			assertFits(lines, width, height);
			assert.ok(lines.every(line => !line.includes("\x1b[2J")));
		}
	}
	height = 10;
	const before = draws;
	store.record({ source: "swarm", id: "c", label: "Worker", state: "running" });
	assert.ok(draws > before);
	const rendered = view.render(48).join("\n");
	assert.match(rendered, /Activity · 3/);
	assert.match(rendered, /检查 🔧 中文任务/);
	view.handleInput("q");
	assert.equal(closes, 1);
	view.handleInput("tui.select.cancel");
	view.handleInput("\x03");
	assert.equal(closes, 3);
	view.dispose();
	const after = draws;
	store.record({ source: "goal", id: "d", label: "Goal", state: "done" });
	assert.equal(draws, after);
});

test("activity overlay scrolls with keys and wheel, follows newest, filters sources and keeps selection while reading", () => {
	const store = new ActivityStore();
	for (let i = 1; i <= 20; i++) {
		store.record({ source: i % 2 ? "tasks" : "jobs", id: `id-${i}`, label: `item ${i}`, state: "running" });
	}
	let draws = 0;
	let height = 8;
	const view = activityPanel({
		store, theme, height: () => height,
		keys: { matches: (data, binding) => data === binding },
		redraw: () => { draws++; },
		done: () => {},
	});
	view.render(50);
	assert.equal(view.selected()?.label, "item 20");
	view.handleInput("tui.select.down");
	assert.equal(view.selected()?.label, "item 19");
	view.handleInput("tui.select.pageDown");
	assert.equal(view.selected()?.label, "item 15");
	const whileReading = view.render(50).join("\n");
	assert.match(whileReading, /item 15/);
	// A new activity arrives while reading older rows: selection stays on the same activity.
	store.record({ source: "tasks", id: "new", label: "new item", state: "waiting" });
	view.render(50);
	assert.equal(view.selected()?.label, "item 15");
	view.handleInput("tui.select.up");
	assert.equal(view.selected()?.label, "item 16");
	const wheel = view.handleMouse({ type: "wheel", wheelDelta: 3 } as never);
	assert.deepEqual(wheel, { handled: true, render: true });
	assert.equal(view.selected()?.label, "item 13");
	view.handleInput("\x1b[H");
	assert.equal(view.selected()?.label, "new item");
	view.handleInput("\x1b[F");
	assert.equal(view.selected()?.label, "item 1");
	view.handleInput("k");
	assert.equal(view.selected()?.label, "item 2");

	// Filter cycling visits every source plus All. Inactive filters show an empty state.
	view.render(50);
	view.handleInput("f");
	const filtered = view.selected();
	assert.ok(filtered);
	view.render(50);
	let title = view.render(60).join("\n");
	assert.match(title, /Activity · (tasks|jobs) · \d+/);
	view.handleInput("f");
	title = view.render(60).join("\n");
	assert.match(title, /Activity · (tasks|jobs) · \d+/);
	view.handleInput("f");
	title = view.render(60).join("\n");
	assert.match(title, /Activity · 21/);

	const jobs = activityPanel({
		store, theme, height: () => 10, initialSource: "jobs",
		keys: { matches: (data, binding) => data === binding },
		redraw: () => {}, done: () => {},
	});
	const jobsText = jobs.render(60).join("\n");
	assert.match(jobsText, /Activity · jobs · 10/);
	assert.match(jobsText, /item 20|item 18/);
	assert.doesNotMatch(jobsText, /item 19/);
	jobs.dispose();
	const empty = activityPanel({
		store, theme, height: () => 10, initialSource: "missing",
		keys: { matches: (data, binding) => data === binding },
		redraw: () => {}, done: () => {},
	});
	assert.match(empty.render(60).join("\n"), /No missing activity yet/);
	empty.dispose();
	view.dispose();
	assert.ok(draws > 0);
});
