import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type KeybindingsManager, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { conversation, type Conversation, type PreviewAction, type Source } from "../dist/preview.js";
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

function peerFixture(height = 16, keys: Pick<KeybindingsManager, "matches"> = getKeybindings()) {
	const log = (prefix: string) => {
		const transcript = new Transcript();
		for (let i = 0; i < 30; i++) transcript.message({ role: "assistant" }, `${prefix} row ${i}`);
		return transcript;
	};
	const peers = [
		{ id: "alpha", title: "Subagent · Alpha", transcript: log("alpha"), allowed: true },
		{ id: "beta", title: "Subagent · Beta", transcript: log("beta"), allowed: true },
		{ id: "gamma", title: "Subagent · Gamma", transcript: log("gamma"), allowed: false },
	];
	let current = { ...peers[0], identity: peers[0].id };
	const sent: { to: string; text: string }[] = [];
	const actions: PreviewAction[] = [];
	let listener: (() => void) | undefined;
	const terminal = { rows: height, columns: 92 };
	const view = () => current ? {
		title: current.title, state: "idle", text: "", cwd: "/project", transcript: current.transcript,
	} : undefined;
	const source: Source = {
		current: view,
		subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
		get message() {
			const target = current;
			if (!target?.allowed) return undefined;
			return { label: `Message ${target.title}`, async send(text: string) { sent.push({ to: target.id, text }); } };
		},
		identity: () => current?.identity,
		move(step) {
			const index = peers.findIndex(item => item.id === current?.id);
			if (index < 0) return false;
			const next = peers[(index + step + peers.length) % peers.length];
			if (!next || next.id === current?.id) return false;
			current = { ...next, identity: next.id };
			return true;
		},
		allowCloseAll: true,
	};
	const ui = conversation(source, {
		theme, keys, expanded: false, done: action => actions.push(action),
		tui: { terminal, requestRender() {} } as unknown as TUI,
	});
	const draw = () => ui.render(terminal.columns).map(stripTerminalSequences).join("\n");
	return {
		ui, draw, terminal, source, sent, actions,
		select(id: string, identity = id) {
			const peer = peers.find(item => item.id === id)!;
			current = { ...peer, identity };
			listener?.();
		},
		replace(id: string, identity: string) {
			const peer = peers.find(item => item.id === id)!;
			current = { ...peer, identity };
			listener?.();
		},
		lost() { current = undefined as never; listener?.(); },
	};
}

const flush = () => new Promise(resolve => setImmediate(resolve));
function type(ui: { handleInput(data: string): void }, text: string) {
	for (const char of text) ui.handleInput(char);
}

test("adjacent peers keep per-recipient scroll, multiline drafts, permissions and send targets", async () => {
	const f = peerFixture(20);
	const { ui, draw, sent, actions } = f;
	assert.match(draw(), /alpha row 29/);
	ui.handleInput("\x1b[H");
	assert.match(draw(), /alpha row 0/);
	assert.doesNotMatch(draw(), /alpha row 29/);

	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Beta/);
	assert.match(draw(), /beta row 29/);
	ui.handleInput("\x1b[H");
	assert.match(draw(), /beta row 0/);

	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Gamma/);
	assert.doesNotMatch(draw(), /m message/);
	ui.handleInput("m");
	assert.doesNotMatch(draw(), /Enter send/);
	assert.deepEqual(sent, []);
	assert.deepEqual(actions, []);

	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Alpha/);
	assert.match(draw(), /alpha row 0/);
	assert.doesNotMatch(draw(), /alpha row 29/);

	ui.handleInput("m");
	type(ui, "alpha draft");
	ui.handleInput("\n");
	type(ui, "second line");
	assert.match(draw(), /alpha draft/);
	assert.match(draw(), /second line/);
	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Beta/);
	assert.match(draw(), /beta row 0/);
	assert.doesNotMatch(draw(), /alpha draft/);
	ui.handleInput("m");
	type(ui, "beta draft");
	ui.handleInput("\n");
	type(ui, "beta line two");
	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Gamma/);
	assert.doesNotMatch(draw(), /alpha draft|beta draft/);
	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Alpha/);
	assert.match(draw(), /alpha row 0/);
	assert.match(draw(), /alpha draft/);
	assert.match(draw(), /second line/);
	assert.doesNotMatch(draw(), /beta draft/);
	ui.handleInput("\t");
	assert.match(draw(), /Subagent · Beta/);
	assert.match(draw(), /beta row 0/);
	assert.match(draw(), /beta draft/);
	assert.match(draw(), /beta line two/);
	assert.match(draw(), /Message Subagent · Beta/);
	ui.handleInput("\r");
	await flush();
	assert.deepEqual(sent, [{ to: "beta", text: "beta draft\nbeta line two" }]);

	ui.handleInput("\u001b[Z");
	assert.match(draw(), /Subagent · Alpha/);
	assert.match(draw(), /alpha draft/);
	assert.match(draw(), /Message Subagent · Alpha/);
	ui.handleInput("\r");
	await flush();
	assert.deepEqual(sent.at(-1), { to: "alpha", text: "alpha draft\nsecond line" });

	ui.handleInput("m");
	type(ui, "discard");
	ui.handleInput("\x1b");
	ui.handleInput("\t");
	ui.handleInput("\u001b[Z");
	assert.doesNotMatch(draw(), /discard/);
	ui.handleInput("m");
	type(ui, "fresh");
	ui.handleInput("\r");
	await flush();
	assert.deepEqual(sent.at(-1), { to: "alpha", text: "fresh" });
	assert.deepEqual(actions, []);
	ui.handleInput("x");
	assert.deepEqual(actions, ["stop"]);
	ui.dispose();
});

test("switching respects configured bindings, preserves close semantics and rejects replacement drift", async () => {
	let seen = "nothing";
	const keys = {
		matches(data: string, binding: string) {
			if (binding === "tui.input.tab") return data === "<next>";
			if (binding === "tui.select.cancel") return data === "<cancel>";
			if (binding === "tui.select.confirm") return data === "<confirm>";
			return getKeybindings().matches(data, binding as Parameters<KeybindingsManager["matches"]>[1]);
		},
	} as unknown as Pick<KeybindingsManager, "matches">;
	const f = peerFixture(18, keys);
	const { ui, draw, sent, actions } = f;
	ui.handleInput("\t");
	assert.match(draw(), /alpha row 29/);
	ui.handleInput("<next>");
	assert.match(draw(), /Subagent · Beta/);
	assert.match(draw(), /beta row 29/);
	ui.handleInput("m");
	ui.handleInput("draft beta");
	// Replacement uses the same visible title but a new identity; the old draft is not sent.
	f.replace("beta", "beta#2");
	assert.deepEqual(actions, ["back"]);
	ui.handleInput("\r");
	await flush();
	assert.deepEqual(sent, []);
	assert.equal(draw(), "");
	ui.dispose();

	const g = peerFixture(12);
	g.ui.handleInput("m");
	g.ui.handleInput("unsent");
	g.replace("alpha", "alpha-replaced");
	assert.deepEqual(g.actions, ["back"]);
	g.ui.handleInput("\r");
	await flush();
	assert.deepEqual(g.sent, []);
	g.ui.dispose();

	const h = peerFixture(12);
	h.ui.handleInput("q");
	assert.deepEqual(h.actions, ["close"]);
	h.ui.dispose();
	const i = peerFixture(12);
	i.ui.handleInput("c");
	assert.deepEqual(i.actions, ["closeAll"]);
	i.ui.dispose();
	const j = peerFixture(12);
	j.ui.handleInput("\x1b");
	assert.deepEqual(j.actions, ["back"]);
	j.ui.dispose();
});

test("peer switching and the restored editor fit narrow viewports", () => {
	const f = peerFixture(12);
	const { ui, terminal, draw } = f;
	ui.focused = true;
	ui.handleInput("\t");
	ui.handleInput("m");
	type(ui, "draft line");
	ui.handleInput("\n");
	type(ui, "second line");
	for (const height of [1, 4, 7, 12, 30]) {
		terminal.rows = height;
		for (const width of [1, 7, 16, 26, 48, 92]) {
			const frame = ui.render(width);
			assert.equal(frame.length, height);
			assertFits(frame, width, height);
		}
	}
	ui.handleInput("\t");
	ui.handleInput("\u001b[Z");
	assert.match(draw(), /draft line/);
	ui.dispose();
});
