import assert from "node:assert/strict";
import test from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { coordinator } from "../src/board.ts";
import { dashboard } from "../src/panel.ts";
import { fixture } from "./fixture.ts";

test("panel handles resizing, wide text, live events, detail views and cleanup requests", async () => {
	const { swarm, add, settle } = fixture();
	let draws = 0;
	let selection: unknown;
	let height = 20;
	const view = dashboard({
		theme, swarm, height: () => height,
		keys: { matches: (data, binding) => data === binding },
		redraw: () => { draws++; }, done: value => { selection = value; },
	});
	function resize() {
		for (const width of [1, 7, 8, 24, 43, 96]) {
			for (height of [3, 10, 28]) {
				const lines = view.render(width);
				assertFits(lines, width, height);
				assert.ok(lines.every(line => !line.includes("\x1b[2J")));
			}
		}
	}
	resize();
	await add("runner");
	settle("runner", "细节\n\x1b[2J🔧 done ".repeat(12));
	assert.ok(draws >= 2);
	for (let tab = 0; tab < 3; tab++) {
		resize();
		view.handleInput("tui.select.confirm");
		if (tab === 0) assert.deepEqual(selection, { type: "preview", name: "runner" });
		resize();
		view.handleInput("tui.select.cancel");
		view.handleInput("tui.input.tab");
	}
	view.render(80);
	view.handleInput("x");
	assert.deepEqual(selection, { type: "kill", name: "runner" });
	view.dispose();
	const before = draws;
	await swarm.post(coordinator, { message: "closed" });
	assert.equal(draws, before);
});

test("reading an older post is stable while new messages arrive", async () => {
	const { swarm } = fixture();
	const view = dashboard({
		theme, swarm, height: () => 10, keys: { matches: (data, binding) => data === binding },
		redraw() {}, done() {},
	}, 1);
	await swarm.post(coordinator, { message: "one" });
	await swarm.post(coordinator, { message: "two" });
	view.render(80);
	view.handleInput("j");
	view.handleInput("tui.select.confirm");
	await swarm.post(coordinator, { message: "three" });
	assert.match(view.render(80).join("\n"), /one/);
	view.dispose();
});
