import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { showError } from "../src/errors.ts";
import { assertFits, theme } from "../../../test-utils/tui.ts";

interface HostOptions {
	rows?: number;
	hasUI?: boolean;
	mode?: string;
	customThrows?: boolean;
	theme?: Theme;
}

function host(options: HostOptions = {}) {
	let panel: Component | undefined;
	let closed = false;
	let customCalls = 0;
	let renders = 0;
	const notices: [string, string][] = [];
	const tui = { terminal: { rows: options.rows ?? 20 }, requestRender() { renders++; } };
	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		ui: {
			custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Component) {
				customCalls++;
				if (options.customThrows) throw new Error("custom unavailable");
				return new Promise<void>(done => {
					panel = factory(tui, options.theme ?? theme, getKeybindings(), () => { closed = true; done(); });
				});
			},
			notify(text: string, level: string) { notices.push([text, level]); },
		},
	} as unknown as ExtensionCommandContext;
	return {
		ctx, tui,
		get panel() { return panel!; },
		get closed() { return closed; },
		get customCalls() { return customCalls; },
		get renders() { return renders; },
		notices,
	};
}

const failure = () => {
	const error = new Error(
		"Request failed for https://alice:hunter2@example.test/v1?api_key=sk-proj-abcdefgh12345678 " +
		"with Authorization: Bearer abcdefgh12345678, OPENAI_API_KEY=supersecret123, ghp_abcdefgh12345678, " +
		"\"password\": \"my secret pass\" and password=hunter2",
	);
	error.stack = "Error: request failed \x1b[31m中文\x1b[0m \x1b]0;bad title\x07\x07\x1b[2J\r\n" +
		"    at run (/tmp/example.ts:12:3)\n" +
		"    at token=anotherSecret123";
	return error;
};

test("dialog shows compact text, expands sanitized details and Ctrl+C closes", async () => {
	const error = failure();
	const originalMessage = error.message;
	const originalStack = error.stack;
	const ui = host({ rows: 14 });
	const pending = showError(ui.ctx, {
		title: "Save failed \x1b[2J",
		summary: "Could not save settings. token=summarySecret",
		recovery: "Run /reload and retry.\x07",
		error,
	});
	const { panel } = ui;
	const compact = panel.render(64).join("\n");
	assert.match(compact, /Save failed/);
	assert.match(compact, /Could not save settings/);
	assert.match(compact, /Run \/reload and retry/);
	assert.match(compact, /Enter details/);
	assert.doesNotMatch(compact, /at run|anotherSecret123|summarySecret/);
	assert.doesNotMatch(compact, /\x1b|\x07|\r/);

	assert.equal(visibleWidth(panel.render(64)[0]), 64);
	panel.handleInput!("e");
	const expanded = panel.render(64).join("\n");
	assert.match(expanded, /at run/);
	assert.match(expanded, /\[redacted\]/);
	assert.match(expanded, /中文/);
	for (const secret of [
		"hunter2", "sk-proj-abcdefgh12345678", "abcdefgh12345678", "supersecret123",
		"ghp_abcdefgh12345678", "my secret pass", "anotherSecret123", "summarySecret",
	]) {
		assert.doesNotMatch(expanded, new RegExp(secret));
	}
	assert.doesNotMatch(expanded, /\x1b|\x07|\r|\t/);
	assert.equal(error.message, originalMessage);
	assert.equal(error.stack, originalStack);

	panel.handleInput!("\x03");
	await pending;
	assert.equal(ui.closed, true);
});

test("explicit copy puts only sanitized details on the clipboard", { skip: process.platform !== "linux" }, async () => {
	const ui = host({ rows: 14 });
	const pending = showError(ui.ctx, {
		title: "Request failed",
		summary: "The provider rejected the request.",
		recovery: "Check the credentials, then retry.",
		error: failure(),
	});
	const envKeys = [
		"DISPLAY", "WAYLAND_DISPLAY", "TERMUX_VERSION", "SSH_CONNECTION", "SSH_CLIENT", "MOSH_CONNECTION",
	] as const;
	const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
	const savedWtSession = process.env.WT_SESSION;
	const originalWrite = process.stdout.write;
	let output = "";
	try {
		for (const key of envKeys) delete process.env[key];
		// Prefer OSC 52 over WSL clipboard interop so the test never launches external tools.
		process.env.WT_SESSION = "test";
		// Capture only the OSC 52 write; forward test-runner output untouched.
		process.stdout.write = (function (chunk: string | Uint8Array, ...rest: unknown[]) {
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (text.startsWith("\x1b]52;c;")) {
				output += text;
				return true;
			}
			return (originalWrite as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
		}) as typeof process.stdout.write;
		ui.panel.handleInput!("c");
		await new Promise(resolve => setImmediate(resolve));
	} finally {
		process.stdout.write = originalWrite;
		for (const key of envKeys) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		if (savedWtSession === undefined) delete process.env.WT_SESSION;
		else process.env.WT_SESSION = savedWtSession;
	}
	const match = output.match(/\x1b\]52;c;([A-Za-z0-9+/=]+)\x07/);
	assert.ok(match, "expected explicit copy to emit OSC 52");
	const copied = Buffer.from(match[1], "base64").toString("utf8");
	assert.match(copied, /\[redacted\]/);
	assert.match(copied, /at run/);
	for (const secret of ["hunter2", "sk-proj-abcdefgh12345678", "supersecret123", "ghp_abcdefgh12345678", "my secret pass"]) {
		assert.doesNotMatch(copied, new RegExp(secret));
	}
	assert.match(stripTerminalSequences(ui.panel.render(64).join("\n")), /Copied sanitized details/);
	ui.panel.handleInput!("\x1b");
	await pending;
});

test("render fits every width and height with CJK text and a styled theme", async () => {
	const colored = {
		...theme,
		fg: (color: string, text: string) => color === "error" ? `\x1b[31m${text}\x1b[0m` : text,
	} as Theme;
	const ui = host({ rows: 20, theme: colored });
	const error = new Error("长错误信息 with 🐈 and https://user:secretpass@example.test/a?token=topsecret");
	error.stack = "Error: 长错误信息 🐈 https://user:secretpass@example.test/a?token=topsecret\n    at 文件.ts:1:1";
	const pending = showError(ui.ctx, {
		title: "保存失败 · 中文标题",
		summary: "无法保存当前配置，请检查权限后重试。αβγδεζηθικλμνξοπρστυφχψω",
		recovery: "运行 /reload 后重试；如果仍然失败，请复制详情。veryLongUnbrokenTokenWithoutSpaces".repeat(2),
		error,
	});
	for (const expanded of [false, true]) {
		if (expanded) ui.panel.handleInput!("e");
		for (const rows of [1, 2, 3, 4, 5, 8, 15, 30]) {
			ui.tui.terminal.rows = rows;
			for (const width of [0, 1, 2, 3, 7, 8, 9, 12, 20, 33, 60, 100]) {
				const lines = ui.panel.render(width);
				assert.ok(lines.length <= Math.max(1, rows - 2), `height ${lines.length} > ${rows - 2} at ${width}x${rows}`);
				assertFits(lines, width, Math.max(1, rows - 2));
				for (const line of lines) assert.doesNotMatch(line, /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/);
				if (width >= 8 && rows >= 6 && lines.length) {
					assert.equal(visibleWidth(lines[0]), width);
				}
			}
		}
	}
	ui.tui.terminal.rows = 30;
	const text = stripTerminalSequences(ui.panel.render(100).join("\n"));
	assert.match(text, /长错误信息/);
	assert.doesNotMatch(text, /secretpass|topsecret/);
	ui.panel.handleInput!("\x1b");
	await pending;
});

test("error formatting cannot mask the original failure, even with throwing accessors", async () => {
	let reads = 0;
	const error = { get message() { reads++; throw new Error("broken message accessor"); } };
	const options = { title: "Test", summary: "Failed", recovery: "Retry", error };
	const rpc = host({ mode: "rpc" });
	await showError(rpc.ctx, options);
	assert.equal(reads, 0);
	assert.equal(rpc.notices.length, 1);
	const tui = host();
	const pending = showError(tui.ctx, options);
	tui.panel.handleInput!("e");
	assert.match(tui.panel.render(60).join("\n"), /No details available/);
	tui.panel.handleInput!("q");
	await pending;
});

test("expanded error rows reflow only on content or width change, and theme invalidation", async () => {
	let layouts = 0;
	const styled = { ...theme, fg(tone: string, value: string) {
		if (tone === "error") layouts++;
		return value;
	} } as Theme;
	const ui = host({ rows: 12, theme: styled });
	const pending = showError(ui.ctx, { title: "Status", summary: "Failed", recovery: "Try again",
		error: "test\u202etext\u2028\n" + "more\n".repeat(30) });
	ui.panel.handleInput!("e");
	const first = ui.panel.render(80).join("\n");
	assert.doesNotMatch(first, /[\u202e\u2028]/);
	ui.panel.handleInput!("j");
	assert.notEqual(ui.panel.render(80).join("\n"), first);
	assert.equal(layouts, 1);
	ui.panel.render(40);
	ui.panel.invalidate();
	ui.panel.render(40);
	ui.panel.handleInput!("e");
	ui.panel.render(40);
	assert.equal(layouts, 4);
	ui.panel.handleInput!("\x1b");
	await pending;
});

test("noninteractive, non-TUI and broken custom hosts receive only a sanitized summary", async () => {
	const error = failure();
	const options = {
		title: "Sync failed",
		summary: "Could not sync. api_key=sk-proj-abcdefgh12345678",
		recovery: "Retry /sync.",
		error,
	};

	const noUi = { hasUI: false, mode: "print", ui: undefined } as unknown as ExtensionCommandContext;
	await showError(noUi, options);

	const print = host({ hasUI: true, mode: "print" });
	await showError(print.ctx, options);
	assert.equal(print.customCalls, 0);
	assert.equal(print.notices.length, 1);
	assert.equal(print.notices[0][1], "error");
	assert.match(print.notices[0][0], /Sync failed: Could not sync/);
	assert.match(print.notices[0][0], /Retry \/sync/);
	assert.doesNotMatch(print.notices[0][0], /hunter2|sk-proj|at run|\x1b/);

	const broken = host({ customThrows: true });
	await showError(broken.ctx, options);
	assert.equal(broken.notices.length, 1);
	assert.match(broken.notices[0][0], /Sync failed/);
	assert.doesNotMatch(broken.notices[0][0], /hunter2|sk-proj|at run/);
});
