import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getKeybindings, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
	SessionManager, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand,
	type ReadonlyFooterDataProvider, type Theme,
} from "@earendil-works/pi-coding-agent";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import extension from "../src/index.ts";

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-footer-"));
	const path = join(home, "statusline.json");
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: home, PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => void>();
	let command: RegisteredCommand;
	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => void) { handlers.set(name, handler); },
		registerCommand(name: string, spec: RegisteredCommand) { assert.equal(name, "statusline"); command = spec; },
		getThinkingLevel: () => "high",
		getSettings: () => ({ compaction: { enabled: false } }),
	} as unknown as ExtensionAPI;
	extension(pi);

	const statuses = new Map([["provider.speed:routed", "fast"], ["provider.usage:other", "stale"], ["notice", "Indexing"]]);
	const sm = SessionManager.inMemory(home);
	const data: ReadonlyFooterDataProvider = {
		getExtensionStatuses: () => statuses, getGitBranch: () => "test",
		getAvailableProviderCount: () => 2,
		onBranchChange() { subscriptions++; return () => { subscriptions--; }; },
	};
	let subscriptions = 0, projections = 0;
	let footer: (Component & { dispose?(): void }) | undefined;
	let editor: Component | undefined;
	const errors: string[] = [];
	const tui = { terminal: { rows: 15 }, requestRender() {} };
	const ctx = {
		sessionManager: sm, hasUI: true, mode: "tui", model: { id: "m1", provider: "routed", reasoning: true },
		getContextUsage() { projections++; return { tokens: 2000, contextWindow: 10000, percent: 20 }; },
		ui: {
			theme,
			setFooter(create?: (tui: unknown, theme: Theme, data: ReadonlyFooterDataProvider) => Component) {
				footer?.dispose?.();
				footer = create?.(tui, theme, data);
			},
			custom(create: (tui: unknown, theme: Theme, keys: unknown, done: (value: unknown) => void) => Component) {
				return new Promise(resolve => { editor = create(tui, theme, getKeybindings(), resolve); });
			},
			notify(text: string, type: string) { if (type !== "info") errors.push(text); },
		},
	} as unknown as ExtensionCommandContext;
	const emit = (event: string) => handlers.get(event)!({}, ctx);
	const run = (args = "") => command.handler(args, ctx);
	return {
		ctx, path, sm, statuses, emit, run, errors, data, tui,
		render: () => footer?.render(105), key: (data: string) => editor!.handleInput!(data),
		preview: (width = 95) => editor!.render(width),
		click: (x: number, y: number) => editor!.handleMouse?.({ type: "click", button: "left", x, y } as TuiMouseEvent),
		projections: () => projections, subscriptions: () => subscriptions,
		complete: (prefix: string) => command.getArgumentCompletions!(prefix),
	};
}

test("the footer is interactive only and stays out of worker sessions", t => {
	const f = fixture(t);
	for (const mode of ["print", "rpc", "json"]) {
		Object.assign(f.ctx, { mode });
		f.emit("session_start");
		assert.equal(f.subscriptions(), 0);
	}
	Object.assign(f.ctx, { mode: "tui" });
	process.env.PI_AGENT_ROLE = "worker";
	f.emit("session_start");
	assert.equal(f.subscriptions(), 0);
	assert.ok(!existsSync(f.path));
});

test("only the context gauge crosses the 70% and 90% color thresholds", t => {
	const f = fixture(t);
	Object.assign(f.ctx.ui, { theme: { fg: (tone: string, value: string) => tone + ":" + value } });
	f.statuses.set("statusline:tps", "12 t/s");
	f.emit("session_start");
	for (const [percent, tone] of [[70, "dim"], [83.6, "warning"], [90, "warning"], [90.1, "error"]] as const) {
		Object.assign(f.ctx, { getContextUsage: () => ({ percent, contextWindow: 828_400 }) });
		f.sm.appendCustomEntry("test", { percent });
		const line = f.render()![1];
		assert.ok(line.startsWith(tone + ":" + percent.toFixed(1) + "%/828k"), line);
		assert.ok(line.endsWith("dim:12 t/s"));
	}
});

test("actual session entries supply billing, cache and context; hot renders do not reproject", t => {
	const f = fixture(t);
	f.emit("session_start");
	assert.deepEqual(f.render()?.slice(1), ["20.0%/10k (manual)", "Indexing"]);
	const usage = {
		input: 80, cacheRead: 120, cacheWrite: 40, output: 100, totalTokens: 340,
		cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
	};
	f.sm.appendMessage({ role: "assistant", api: "openai-responses", content: [], provider: "routed", model: "m1",
		usage, timestamp: Date.now(), stopReason: "stop" });
	f.sm.appendUsage("test", "routed", "m1", usage);
	assert.match(f.render()![1], /CH 50.0% · \$0.600/);
	f.statuses.set("provider.usage:routed", "5h 88%");
	f.statuses.set("statusline:tps", "55 t/s");
	f.statuses.set("statusline:subagents", "agents 2");
	f.statuses.set("statusline:swarm", "swarm 1");
	for (let i = 0; i < 50; i++) {
		const rows = f.render()!;
		assert.match(rows[0], /\(routed\) m1 · high · fast/);
		assert.match(rows[1], /5h 88% +55 t\/s$/);
		assert.equal(rows[2], "Indexing");
	}
	assert.equal(f.projections(), 2);
	f.ctx.model!.id = "m2";
	f.render();
	assert.equal(f.projections(), 3);
	assert.equal(f.subscriptions(), 1);
	f.emit("session_shutdown");
	assert.equal(f.subscriptions(), 0);
	assert.equal(f.sm.getEntries().length, 2);
	assert.ok(!existsSync(f.path));
});

test("real Pi key decoding: preview, move, toggle, cancel, save, disable and restore", async t => {
	const f = fixture(t);
	f.emit("session_start");
	const original = f.render();
	assert.equal(await f.complete("off"), null);
	const cancel = f.run();
	f.key("\x1b[C");
	assert.ok(f.preview().some(line => line.includes("Minimal")));
	assert.deepEqual(f.render(), original);
	f.key("\x1b");
	await cancel;
	assert.equal(existsSync(f.path), false);
	f.statuses.set("statusline:git-changes", "+10");
	const save = f.run();
	f.key("\x1b[A");
	f.key(" ");
	f.key("\t");
	f.key("\x1b[D");
	assert.ok(f.preview().some(line => line.includes("high · +10 · fast")));
	for (const width of [9, 20, 32, 63]) {
		const preview = f.preview(width);
		assertFits(preview, width, f.tui.terminal.rows);
	}
	f.key("\r");
	await save;
	const config = JSON.parse(readFileSync(f.path, "utf8"));
	assert.deepEqual(config.lines[0].right, ["provider", "model", "thinking", "git-changes", "speed"]);
	assert.match(f.render()![0], /high · \+10 · fast/);
	await f.run("off");
	assert.equal(f.render(), undefined);
	const temporary = f.run();
	f.key("\x1b");
	await temporary;
	assert.equal(f.subscriptions(), 0);
	await f.run("on");
	assert.match(f.render()![0], /high · \+10 · fast/);
	await f.run("minimal");
	assert.equal(f.render()?.length, 2); // one configured row plus the extension notice
	assert.deepEqual(f.errors, []);
});

test("editor follows the selected component between visual lanes, including click selection", async t => {
	const f = fixture(t);
	f.tui.terminal.rows = 38;
	f.emit("session_start");
	const opened = f.run();
	const frame = f.preview(98);
	const line = frame.findIndex(s => s.includes("Provider") && s.includes("Model"));
	assert.ok(line > 0);
	assert.ok(f.click(frame[line].indexOf("Model") + 1, line)?.handled);
	assert.match(f.preview(98).join("\n"), /› Model/);
	f.key("\t");
	assert.match(f.preview(98).join("\n"), /Line 2.*› Model/);
	f.key(" ");
	assert.match(f.preview(98).join("\n"), /Hidden.*› Model/);
	f.key(" ");
	f.key("\x1b[D");
	assert.match(f.preview(98).join("\n"), /Line 2.*› Model.*Quota or cost/);
	for (const h of [3, 7, 9, 10, 15, 23, 45]) {
		f.tui.terminal.rows = h;
		for (const w of [1, 15, 24, 28, 38, 48, 62, 70, 87, 94, 98]) assertFits(f.preview(w), w, h - 2);
	}
	f.key("\x1b");
	await opened;
	assert.equal(existsSync(f.path), false);
});

test("worker slots can be positioned without enabling either optional plugin by default", async t => {
	const f = fixture(t);
	f.emit("session_start");
	f.statuses.set("statusline:subagents", "agents 2");
	f.statuses.set("statusline:swarm", "swarm 1");
	assert.doesNotMatch(f.render()!.join(" "), /agents 2|swarm 1/);
	writeFileSync(f.path, JSON.stringify({ lines: [{ left: ["subagents", "swarm"], right: [] }] }));
	await f.run("reload");
	assert.equal(f.render()![0], "agents 2 · swarm 1");
	f.statuses.delete("statusline:subagents");
	f.statuses.delete("statusline:swarm");
	assert.deepEqual(f.render(), ["Indexing"]);
});

test("malformed or concurrently edited settings are never overwritten by the editor", async t => {
	const f = fixture(t);
	f.emit("session_start");
	const opened = f.run();
	writeFileSync(f.path, '{"separator":" / "}');
	f.key("\r");
	await opened;
	assert.equal(readFileSync(f.path, "utf8"), '{"separator":" / "}');
	assert.match(f.errors[0], /changed while editing/);
	await f.run("reload");
	assert.match(f.render()![0], /m1 \/ high/);
	writeFileSync(f.path, "broken");
	await f.run("balanced");
	assert.equal(readFileSync(f.path, "utf8"), "broken");
	assert.match(f.render()![0], /m1 \/ high/);
	assert.match(f.errors[1], /statusline\.json/);
});
