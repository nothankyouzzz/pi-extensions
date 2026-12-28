import assert from "node:assert/strict";
import test from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { coordinator } from "../src/board.ts";
import { initTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { dashboard, show } from "../src/panel.ts";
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

initTheme("dark");
const flushUi = () => new Promise(resolve => setImmediate(resolve));
function typing(component: Component, text: string) {
	for (const char of text) component.handleInput!(char);
}

function mockUi(handlers: ((component: Component, draw: (width?: number) => string) => void | Promise<void>)[], options: {
	confirm?: (title: string, text: string) => boolean | Promise<boolean>;
	input?: (title: string) => string | undefined;
} = {}) {
	const confirmations: string[] = [];
	const notifications: string[] = [];
	const running: Promise<void>[] = [];
	let index = 0;
	const ctx = {
		mode: "tui",
		ui: {
			getToolsExpanded: () => false,
			custom(factory: (...args: any[]) => Component) {
				const handler = handlers[index++];
				assert.ok(handler, `unexpected custom screen ${index}`);
				const terminal = { rows: 24, columns: 96 };
				const tui = { terminal, requestRender() {} } as unknown as TUI;
				return new Promise((resolve, reject) => {
					const component = factory(tui, theme, getKeybindings(), resolve);
					const draw = (width = 96) => component.render(width).map(stripTerminalSequences).join("\n");
					const result = Promise.resolve().then(() => handler(component, draw));
					running.push(result);
					result.catch(reject);
				});
			},
			async confirm(title: string, text: string) {
				confirmations.push(title);
				return options.confirm ? options.confirm(title, text) : true;
			},
			async input(title: string) {
				return options.input ? options.input(title) : undefined;
			},
			notify(text: string) { notifications.push(text); },
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, confirmations, notifications, done: () => Promise.all(running) };
}

test("swarm preview switches adjacent workers with separate drafts and selected recipient", async () => {
	const { swarm, add, settle, sent } = fixture();
	await add("one");
	await add("two");
	settle("one", "one done");
	settle("two", "two done");
	let selectedTwo = false;
	const mock = mockUi([
		(_component, draw) => { draw(); _component.handleInput!("\r"); },
		async (component, draw) => {
			assert.match(draw(), /Swarm · @one/);
			component.handleInput!("m");
			typing(component, "one draft");
			component.handleInput!("\n");
			typing(component, "line two");
			component.handleInput!("\t");
			assert.match(draw(), /Swarm · @two/);
			assert.doesNotMatch(draw(), /one draft/);
			component.handleInput!("m");
			assert.match(draw(), /Public post to @two/);
			typing(component, "two draft");
			component.handleInput!("\t");
			assert.match(draw(), /Swarm · @one/);
			assert.match(draw(), /one draft/);
			assert.match(draw(), /Public post to @one/);
			component.handleInput!("\r");
			await flushUi();
			assert.equal(swarm.board.history.at(-1)?.message, "one draft\nline two");
			assert.deepEqual(swarm.board.history.at(-1)?.targets, ["one"]);
			component.handleInput!("\t");
			assert.match(draw(), /Swarm · @two/);
			assert.match(draw(), /two draft/);
			component.handleInput!("\r");
			await flushUi();
			assert.equal(swarm.board.history.at(-1)?.message, "two draft");
			assert.deepEqual(swarm.board.history.at(-1)?.targets, ["two"]);
			component.handleInput!("\x1b");
		},
		(_component, draw) => {
			const frame = draw();
			assert.match(frame, /› @two/);
			assert.doesNotMatch(frame, /› @one/);
			selectedTwo = true;
			_component.handleInput!("q");
		},
	]);
	await show(swarm, mock.ctx, "");
	assert.ok(selectedTwo);
	assert.ok(sent.some(message => message.id === "one"));
	assert.ok(sent.some(message => message.id === "two"));
	await mock.done();
});

test("swarm stop confirmation cannot follow a reused worker name", async () => {
	const { swarm, add, settle, killed, live } = fixture();
	await add("reader");
	settle("reader", "done");
	const mock = mockUi([
		(component, draw) => { draw(); component.handleInput!("\r"); },
		(component, draw) => {
			assert.match(draw(), /Swarm · @reader/);
			component.handleInput!("x");
		},
	], {
		async confirm(title) {
			assert.match(title, /@reader/);
			// Replace the worker while the confirmation dialog is open.
			await swarm.manage({ action: "kill", name: "reader" });
			await add("reader");
			return true;
		},
	});
	await show(swarm, mock.ctx, "");
	await mock.done();
	assert.deepEqual(killed, ["reader"], "only the old worker was stopped");
	assert.deepEqual(live.get("reader")?.state, "working", "the replacement stayed alive");
	assert.equal(swarm.status().workers.length, 1);
	assert.equal(swarm.status("reader").workers[0].state, "working");
});

test("swarm preview closes back when its worker disappears or is replaced", async () => {
	const { swarm, add, settle, sent } = fixture();
	await add("reader");
	settle("reader", "done");
	const mock = mockUi([
		async (component, draw) => {
			assert.match(draw(), /Swarm · @reader/);
			component.handleInput!("m");
			typing(component, "unsent");
			await swarm.manage({ action: "kill", name: "reader" });
			await add("reader");
			settle("reader", "fresh");
			component.handleInput!("\r");
			await flushUi();
		},
	]);
	await show(swarm, mock.ctx, "", "reader");
	await mock.done();
	assert.equal(sent.length, 0);
	assert.ok(!JSON.stringify(swarm.board.history).includes("unsent"));
	assert.equal(swarm.status().workers[0].state, "idle");
});
