import assert from "node:assert/strict";
import test from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { roster } from "../src/roster.ts";
import type { Row } from "../src/team.ts";

function fixture() {
	const lifetime = new AbortController();
	const rows: Row[] = [];
	const stopped: string[] = [];
	let change: (() => void) | undefined;
	let height = 12;
	let renders = 0;
	let closed = 0;
	let chosen: string | undefined;
	const component = roster({
		rows: () => rows, lifetime, subscribe(fn) { change = fn; return () => { change = undefined; }; },
		async stop(id) { stopped.push(id); },
	}, {
		theme, height: () => height, render() { renders++; }, close(id) { chosen = id; closed++; },
		keys: { matches: (data, binding) => data === binding },
	});
	return {
		rows, component, lifetime, stopped, resize(n: number) { height = n; },
		notify() { change?.(); return renders; }, countClosed() { return closed; }, chosen: () => chosen,
	};
}

function item(i: number): Row {
	return { id: `sub-${i}`, role: `检查 👩‍💻 ${i}`, state: "working" };
}

test("live roster scrolls and resizes, respects configured keys, and unsubscribes on close", () => {
	const f = fixture();
	const { handleInput, render } = f.component;
	assert.match(render(76).join(""), /No active/);
	f.rows.push(...Array.from({ length: 16 }, (_, i) => item(i)));
	assert.equal(f.notify(), 1);
	handleInput("j");
	assert.match(render(72).join("\n"), /› working.*sub-1/);
	for (const h of [1, 4, 8, 24]) {
		f.resize(h);
		for (const width of [1, 7, 8, 12, 21, 69]) assertFits(render(width), width, h);
	}
	handleInput("tui.select.pageDown");
	assert.match(render(72).join("\n"), /› working.*sub-15/);
	handleInput("k");
	handleInput("tui.select.confirm");
	assert.equal(f.chosen(), "sub-14");
	assert.equal(f.countClosed(), 1);
	const renders = f.notify();
	assert.equal(f.notify(), renders);
	f.lifetime.abort();
	assert.equal(f.countClosed(), 1);
});

test("confirmation targets an ID, never a row that moved into its place", () => {
	const f = fixture();
	f.rows.push(item(1), item(2));
	const { handleInput, render } = f.component;
	handleInput("x");
	assert.match(render(80).join(""), /Stop sub-1/);
	f.rows.shift();
	handleInput("y");
	assert.deepEqual(f.stopped, []);
	handleInput("x");
	handleInput("tui.select.cancel");
	assert.deepEqual(f.stopped, []);
	handleInput("x");
	handleInput("y");
	assert.deepEqual(f.stopped, ["sub-2"]);
	f.lifetime.abort();
	assert.equal(f.countClosed(), 1);
});
