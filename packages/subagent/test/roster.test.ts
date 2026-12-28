import assert from "node:assert/strict";
import test from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { initTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { roster, show } from "../src/roster.ts";
import type { Row } from "../src/team.ts";
import { lead, setup, task } from "./fake.ts";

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

initTheme("dark");
const settle = () => new Promise(resolve => setImmediate(resolve));
function typing(component: Component, text: string) {
	for (const char of text) component.handleInput!(char);
}

function mockUi(handlers: ((component: Component, draw: (width?: number) => string) => void | Promise<void>)[], options: {
	confirm?: (title: string, text: string) => boolean | Promise<boolean>;
} = {}) {
	const confirmations: string[] = [];
	let index = 0;
	const ctx = {
		mode: "tui",
		ui: {
			getToolsExpanded: () => false,
			custom(factory: (...args: any[]) => Component) {
				const handler = handlers[index++];
				assert.ok(handler, `unexpected custom screen ${index}`);
				const terminal = { rows: 24, columns: 88 };
				const tui = { terminal, requestRender() {} } as unknown as TUI;
				return new Promise((resolve, reject) => {
					const component = factory(tui, theme, getKeybindings(), resolve);
					const draw = (width = 88) => component.render(width).map(stripTerminalSequences).join("\n");
					queueMicrotask(() => {
						Promise.resolve(handler(component, draw)).catch(reject);
					});
				});
			},
			async confirm(title: string, text: string) {
				confirmations.push(title);
				return options.confirm ? options.confirm(title, text) : true;
			},
			notify() {},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, confirmations };
}

test("preview switches between adjacent live workers with separate drafts and permissions", async () => {
	const { team, pool, released } = setup();
	await team.request("invoke_subagent", { ...task, type_name: lead.name, role: "Lead", prompt: "First" });
	await team.request("invoke_subagent", { ...task, type_name: "self", role: "Second", prompt: "Second" });
	const [first, second] = pool.starts;
	await pool.request(first.id, "invoke_subagent", { ...task, role: "Nested", prompt: "Nested" });
	const nested = pool.starts[2];
	let sawSelected = false;
	const { ctx } = mockUi([
		(component) => { component.handleInput!("\r"); },
		async (component, draw) => {
			assert.match(draw(), new RegExp(first.id));
			component.handleInput!("m");
			typing(component, "first draft");
			component.handleInput!("\n");
			typing(component, "line two");
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(second.id));
			assert.doesNotMatch(draw(), /first draft/);
			component.handleInput!("m");
			typing(component, "second draft");
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(nested.id));
			assert.doesNotMatch(draw(), /m message|Enter send|second draft/);
			component.handleInput!("m");
			assert.doesNotMatch(draw(), /Enter send/);
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(first.id));
			assert.match(draw(), /first draft/);
			assert.match(draw(), /line two/);
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(second.id));
			assert.match(draw(), /second draft/);
			component.handleInput!("\r");
			await settle();
			assert.equal(pool.messages.at(-1)?.id, second.id);
			assert.match(pool.messages.at(-1)!.text, /second draft$/);
			component.handleInput!("\t");
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(first.id));
			assert.match(draw(), /first draft/);
			component.handleInput!("\r");
			await settle();
			assert.equal(pool.messages.at(-1)?.id, first.id);
			assert.match(pool.messages.at(-1)!.text, /first draft\nline two$/);
			// Back returns to the roster focused on the active preview recipient.
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(second.id));
			component.handleInput!("\x1b");
		},
		(component, draw) => {
			const frame = draw();
			assert.match(frame, new RegExp(`› .*${second.id}`));
			assert.doesNotMatch(frame, new RegExp(`› .*${first.id}`));
			sawSelected = true;
			component.handleInput!("q");
		},
	]);
	await show(team, ctx);
	assert.ok(sawSelected);
	// Nested workers stayed read-only; only the two direct children were messaged.
	assert.deepEqual(pool.messages.map(message => message.id), [second.id, first.id]);
	await team.close();
	assert.equal(released.length, 3);
});

test("stop from a switched preview confirms and stops the displayed recipient", async () => {
	const { team, pool } = setup();
	await team.request("invoke_subagent", { ...task, role: "One", prompt: "One" });
	await team.request("invoke_subagent", { ...task, role: "Two", prompt: "Two" });
	const [one, two] = pool.starts;
	let rosterClosed = false;
	const { ctx, confirmations } = mockUi([
		(component) => { component.handleInput!("\r"); },
		(component, draw) => {
			component.handleInput!("\t");
			assert.match(draw(), new RegExp(two.id));
			component.handleInput!("x");
		},
		(component) => { rosterClosed = true; component.handleInput!("q"); },
	], { confirm: title => { assert.match(title, new RegExp(two.id)); return true; } });
	await show(team, ctx);
	assert.equal(confirmations.length, 1);
	assert.deepEqual(pool.killed, [two.id]);
	assert.deepEqual(team.rows().map(row => row.id), [one.id]);
	assert.ok(rosterClosed);
	await team.close();
});
