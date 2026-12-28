import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { registerInspector as context } from "../src/index.ts";
import { inspect } from "../src/inspect.ts";
import { createPanel } from "../src/panel.ts";
import { pages, summary } from "../src/report.ts";
import { fixture, tool } from "./fixture.ts";

function sample(t: TestContext) {
	const { pi, ctx, session } = fixture(t);
	const tools = Array.from({ length: 60 }, (_, i) => tool(`tool-${i.toString().padStart(2, "0")}`, "size".repeat(60 - i)));
	tools.unshift(tool("\x1b[31m秘密\x1b[0m\n\x1b[2Jprivate-tool", "private".repeat(120)));
	pi.getAllTools = () => tools;
	pi.getActiveTools = () => tools.map(item => item.name);
	ctx.getSystemPrompt = () => "private-prompt";
	session.appendMessage({ role: "user", timestamp: 0, content: "private-user" });
	session.appendMessage({
		role: "toolResult", toolName: "private-result", content: [{ type: "text", text: "private-content" }],
		isError: false, toolCallId: "private-call", timestamp: 0,
	});
	return { pi, ctx, session };
}

function controls() {
	return {
		keys: new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": "s" }),
		theme, height: () => 10, redraw() {}, close() {}, async copy(_text: string) {},
	};
}

const click: TuiMouseEvent = {
	type: "click", button: "left", x: 25, y: 1, screenX: 45, screenY: 8, width: 90, height: 10,
	shift: false, ctrl: false, alt: false,
};

test("resize, scrolling and theme invalidation keep every page inside the supplied bounds", t => {
	const { pi, ctx } = sample(t);
	const host = controls();
	const ui = createPanel(inspect(pi, ctx), "Overview", host);
	for (const [width, height] of [[90, 23], [40, 15], [25, 8], [16, 7], [8, 3], [3, 1], [1, 1], [70, 18]]) {
		host.height = () => height;
		for (const page of pages) {
			ui.invalidate();
			const lines = ui.render(width);
			assertFits(lines, width, height);
			if (width >= 70) assert.match(lines[1], new RegExp(`\\[${page}\\]`));
			assert.doesNotMatch(lines.join(""), /\x1b\[2J|\x1b\[31m|private-content|private-user|private-prompt/);
			ui.handleInput!("\x1b[F");
			assertFits(ui.render(width), width, height);
			ui.handleInput!("\t");
		}
	}
});

test("local tab clicks, wheel delta, user keybindings, paging and close", t => {
	const { pi, ctx } = sample(t);
	const host = controls();
	let closed = 0;
	host.close = () => { closed++; };
	const ui = createPanel(inspect(pi, ctx), "Overview", host);
	const draw = () => ui.render(90).map(stripTerminalSequences).join("\n");
	assert.match(draw(), /\[Overview\]/);
	assert.equal(ui.handleMouse!({ ...click, y: 3 }), undefined);
	assert.equal(ui.handleMouse!(click)?.handled, true);
	assert.match(draw(), /\[Tools\].*\n.*Declared tools.*\n.*秘密.*private-tool/);
	assert.equal(ui.handleMouse!({ ...click, type: "wheel", wheelDelta: 4 })?.handled, true);
	assert.match(draw(), /5–10\/64/);
	ui.handleInput!("s");
	assert.match(draw(), /6–11\/64/);
	ui.handleInput!("\x1b[6~");
	assert.match(draw(), /12–17\/64/);
	ui.handleInput!("\x1b[F");
	assert.match(draw(), /private-result/);
	ui.handleMouse!({ ...click, type: "wheel", wheelDelta: -100 });
	assert.match(draw(), /1–6\/64/);
	ui.handleInput!("\x1b[Z");
	assert.match(draw(), /\[Messages\]/);
	ui.handleInput!("4");
	assert.match(draw(), /\[Heaviest\]/);
	ui.handleInput!("\x1b");
	ui.handleInput!("q");
	assert.equal(closed, 1);
});

test("copy requires an explicit key, sends only aggregate data and handles clipboard failure", async t => {
	const { pi, ctx } = sample(t);
	const snapshot = inspect(pi, ctx);
	const host = controls();
	const copied: string[] = [];
	host.copy = async text => { copied.push(text); };
	const ui = createPanel(snapshot, "Heaviest", host);
	assert.match(ui.render(90).join("\n"), /private-tool/);
	assert.equal(copied.length, 0);
	ui.handleInput!("c");
	await Promise.resolve();
	assert.deepEqual(copied, [summary(snapshot)]);
	assert.match(copied[0], /Pi reported.*\nUsed \(25.0%\): 50,000/);
	assert.doesNotMatch(copied[0], /private|秘密|tool-00|fixture|\x1b/);
	assert.match(ui.render(90).join("\n"), /Summary copied/);
	host.copy = async () => { throw new Error("private"); };
	ui.handleInput!("c");
	await Promise.resolve();
	assert.match(ui.render(90).join("\n"), /Copy failed/);
});

test("command completes partial arguments only; RPC and /context text notify without writing session entries", async t => {
	const { pi, ctx, session } = sample(t);
	let command!: Omit<RegisteredCommand, "name" | "sourceInfo">;
	context({ ...pi, registerCommand(name, options) {
		assert.equal(name, "context");
		command = options;
	} } as ExtensionAPI);
	assert.deepEqual(await command.getArgumentCompletions!("he"), [{ value: "heaviest", label: "heaviest" }]);
	assert.equal(await command.getArgumentCompletions!("heaviest"), null);
	const notifications: string[] = [];
	const before = structuredClone(session.getEntries());
	const ui = { notify(text: string) { notifications.push(text); } };
	for (const mode of ["rpc", "tui"] as const) {
		await command.handler(mode === "rpc" ? "" : "text", { ...ctx, mode, ui, hasUI: true } as ExtensionCommandContext);
	}
	const expected = summary(inspect(pi, ctx));
	assert.deepEqual(notifications, [expected, expected]);
	for (const [mode, out] of [["print", process.stdout], ["json", process.stderr]] as const) {
		const written: string[] = [];
		const spy = t.mock.method(out, "write", (text: string) => { written.push(text); return true; });
		try {
			await command.handler("", { ...ctx, mode, hasUI: false } as ExtensionCommandContext);
		} finally {
			spy.mock.restore();
		}
		assert.deepEqual(written, [expected + "\n"]);
	}
	assert.deepEqual(session.getEntries(), before);
});
