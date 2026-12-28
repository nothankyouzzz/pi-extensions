import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext,
	type RegisteredCommand, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { offerSideEditor } from "@nothankyouzzz/pi-contracts/side";
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, type Component } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import diff from "../src/index.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));

function withHostEnv<T>(fn: () => T): T {
	const saved = {
		role: process.env.PI_AGENT_ROLE,
		subagent: process.env.PI_SUBAGENT_ID,
		swarm: process.env.PI_SWARM_MEMBER,
	};
	delete process.env.PI_AGENT_ROLE;
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SWARM_MEMBER;
	try {
		return fn();
	} finally {
		if (saved.role === undefined) delete process.env.PI_AGENT_ROLE; else process.env.PI_AGENT_ROLE = saved.role;
		if (saved.subagent === undefined) delete process.env.PI_SUBAGENT_ID; else process.env.PI_SUBAGENT_ID = saved.subagent;
		if (saved.swarm === undefined) delete process.env.PI_SWARM_MEMBER; else process.env.PI_SWARM_MEMBER = saved.swarm;
	}
}

function testEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || key === "GIT_INDEX_FILE" || key === "GIT_EXTERNAL_DIFF" || key.startsWith("GIT_CONFIG_")) {
			delete env[key];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_SYSTEM = "/dev/null";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_PAGER = "cat";
	env.PAGER = "cat";
	return env;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: testEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(t: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-ext-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	return cwd;
}

function write(cwd: string, path: string, content: string | Buffer) {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), content);
}

function commit(cwd: string, message = "commit") {
	git(cwd, "add", "-A", "--");
	git(cwd, "commit", "-q", "-m", message);
}

interface HarnessOptions {
	cwd: string;
	mode?: string;
	trusted?: boolean;
	rows?: number;
}

function harness(t: TestContext, options: HarnessOptions) {
	let command: RegisteredCommand | undefined;
	let tool: ToolDefinition | undefined;
	const drafts: string[] = [];
	const notices: Array<{ text: string; level?: string }> = [];
	const session = SessionManager.inMemory(options.cwd);
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let draft = "";
	let window: Component | undefined;
	let closed = 0;
	let customCalls = 0;
	const terminal = { rows: options.rows ?? 24 };
	const pi = {
		on() {},
		events: createEventBus(),
		registerCommand(name: string, value: RegisteredCommand) { assert.equal(name, "diff"); command = value; },
		registerTool(value: ToolDefinition) { tool = value; },
	} as unknown as ExtensionAPI;
	withHostEnv(() => diff(pi));
	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: true,
		cwd: options.cwd,
		isProjectTrusted: () => options.trusted ?? true,
		signal: undefined,
		sessionManager: session,
		ui: {
			custom(factory: (...params: unknown[]) => Component) {
				customCalls++;
				return new Promise(resolve => {
					const tui = { terminal, requestRender() {} };
					window = factory(tui, theme, keys, (value?: unknown) => { closed++; resolve(value); });
				});
			},
			notify(text: string, level?: string) { notices.push({ text, level }); },
			getEditorText: () => draft,
			setEditorText(text: string) { drafts.push(text); },
		},
	} as unknown as ExtensionCommandContext;
	const toolCtx = {
		cwd: options.cwd,
		isProjectTrusted: () => options.trusted ?? true,
		signal: undefined,
		tools: [],
	} as unknown as ExtensionToolContext;
	function run(args: string) {
		assert.ok(command, "/diff should be registered");
		return command.handler(args, ctx);
	}
	function draw(width = 90) {
		assert.ok(window, "overlay is not open");
		return window.render(width).map(stripTerminalSequences).join("\n");
	}
	return {
		get pi() { return pi; },
		get command() { return command; },
		get tool() { return tool; },
		notices, drafts, session, ctx, toolCtx, terminal,
		get customCalls() { return customCalls; },
		get closed() { return closed; },
		get window() { return window; },
		run, draw,
		draft: (text: string) => { draft = text; },
		key: (data: string) => {
			assert.ok(window, "overlay is not open");
			window.handleInput!(data);
		},
		mouse: (event: Parameters<NonNullable<Component["handleMouse"]>>[0]) => {
			assert.ok(window, "overlay is not open");
			return window.handleMouse!(event);
		},
	};
}

async function waitOpen(h: { window: Component | undefined }, label = "overlay"): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (h.window) return;
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label} to open`);
}

async function waitDraw(h: { draw(width?: number): string }, pattern: RegExp, label = "rendered patch"): Promise<void> {
	for (let i = 0; i < 400; i++) {
		try {
			if (pattern.test(h.draw())) return;
		} catch {}
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function settle<T>(promise: Promise<T>, label: string, timeoutMs = 8000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function changesFixture(t: TestContext) {
	const cwd = makeRepo(t);
	write(cwd, "base.txt", "base\n");
	write(cwd, "a.txt", "one\ntwo\n");
	commit(cwd, "base");
	git(cwd, "checkout", "-q", "-b", "feature");
	write(cwd, "committed.txt", "branch change\n");
	commit(cwd, "feature work");
	write(cwd, "a.txt", "one\nTWO\nthree\n");
	write(cwd, "b.txt", "second file\n");
	write(cwd, "untracked.txt", "surprise\n");
	write(cwd, "staged.txt", "staged content\n");
	git(cwd, "add", "--", "staged.txt");
	return cwd;
}

test("registers /diff and change_summary for hosts, but nothing for workers", () => {
	const plain = mkdtempSync(join(tmpdir(), "pi-diff-empty-"));
	try {
		const h = harness({} as TestContext, { cwd: plain });
		assert.ok(h.command);
		assert.ok(h.tool);
		assert.equal(h.tool!.name, "change_summary");
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}

	const hits: string[] = [];
	const pi = {
		on() {},
		registerCommand(name: string) { hits.push("command:" + name); },
		registerTool(tool: ToolDefinition) { hits.push("tool:" + tool.name); },
	} as unknown as ExtensionAPI;
	const saved = { ...process.env };
	try {
		process.env.PI_AGENT_ROLE = "worker";
		diff(pi);
		delete process.env.PI_AGENT_ROLE;
		process.env.PI_SUBAGENT_ID = "child-1";
		diff(pi);
		delete process.env.PI_SUBAGENT_ID;
		process.env.PI_SWARM_MEMBER = "shared-1";
		diff(pi);
	} finally {
		for (const key of ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"]) {
			if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
		}
	}
	assert.deepEqual(hits, []);
});

test("trusted project is required before any Git access", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd, trusted: false });
	await h.run("");
	assert.equal(h.customCalls, 0);
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0].text, /Trust this project/);
	await assert.rejects(
		() => h.tool!.execute("id", { mode: "working" }, undefined, undefined, h.toolCtx),
		/Trust this project/,
	);
});

test("non-repositories answer gracefully in TUI, text and tool paths", async t => {
	const plain = mkdtempSync(join(tmpdir(), "pi-diff-nonrepo-"));
	t.after(() => rmSync(plain, { recursive: true, force: true }));
	const h = harness(t, { cwd: plain });
	await h.run("");
	assert.equal(h.customCalls, 0);
	assert.match(h.notices[0].text, /not a Git repository/);
	const result = await h.tool!.execute("id", {}, undefined, undefined, h.toolCtx);
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /not a Git repository/);
	assert.equal((result.details as { available: boolean }).available, false);
});

test("TUI lists counts, opens a scrollable patch, switches modes and closes without side effects", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd, rows: 24 });
	const before = JSON.stringify(h.session.getEntries());
	const opened = h.run("");
	await waitOpen(h);
	const list = h.draw();
	assert.match(list, /Diff · Working tree vs HEAD/);
	assert.match(list, /\[Working\]|Working 4/);
	assert.match(list, /a\.txt/);
	assert.match(list, /\+2 -1/);
	assert.match(list, /untracked\.txt/);
	assert.match(list, /untracked/);
	assert.match(list.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " "), /not attributed to the agent/);
	assert.equal((list.match(/›/g) ?? []).length, 1);
	assert.match(list.split("\n").find(line => line.includes("›")) ?? "", /a\.txt/);

	h.key("j");
	assert.match(h.draw().split("\n").find(line => line.includes("›")) ?? "", /b\.txt/);
	h.key("j");
	assert.match(h.draw().split("\n").find(line => line.includes("›")) ?? "", /staged\.txt/);
	h.key("j");
	assert.match(h.draw().split("\n").find(line => line.includes("›")) ?? "", /untracked\.txt/);
	h.key("k");
	assert.match(h.draw().split("\n").find(line => line.includes("›")) ?? "", /staged\.txt/);

	h.key("\r");
	await waitDraw(h, /\+staged content/);
	const patch = h.draw();
	assert.match(patch, /Diff · Working tree vs HEAD · staged\.txt/);
	assert.match(patch, /\+staged content/);
	assert.match(patch, /\? ask/);

	// Esc returns to the list while keeping the overlay open.
	h.key("\x1b");
	assert.match(h.draw(), /Diff · Working tree vs HEAD/);
	assert.doesNotMatch(h.draw(), /\+staged content/);

	h.key("\t");
	assert.match(h.draw(), /Diff · Staged vs HEAD/);
	assert.match(h.draw(), /staged\.txt/);
	assert.doesNotMatch(h.draw(), /untracked\.txt/);
	h.key("3");
	assert.match(h.draw(), /Diff · Branch vs main/);
	assert.match(h.draw(), /committed\.txt/);
	assert.doesNotMatch(h.draw(), /untracked\.txt/);
	h.key("1");
	assert.match(h.draw(), /Diff · Working tree vs HEAD/);

	h.key("\x1b");
	await settle(opened, "overlay close");
	assert.equal(h.drafts.length, 0);
	assert.deepEqual(JSON.parse(JSON.stringify(h.session.getEntries())), JSON.parse(before));
});

test("? puts a bounded question and selected diff into the draft without submitting", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd });
	const before = JSON.stringify(h.session.getEntries());
	const opened = h.run("");
	await waitOpen(h);
	h.draft("existing draft");
	h.key("?");
	await settle(opened, "draft question from list");
	assert.equal(h.drafts.length, 1);
	const draft = h.drafts[0];
	assert.ok(draft.startsWith("existing draft\n\nPlease review this change in a.txt (Working tree vs HEAD):"));
	assert.match(draft, /```diff/);
	assert.match(draft, /-two/);
	assert.match(draft, /\+TWO/);
	assert.match(draft, /What looks risky or wrong/);
	assert.ok(draft.length < 5000);
	assert.equal(h.notices.length, 0);
	assert.equal(JSON.stringify(h.session.getEntries()), before);
	assert.equal(h.closed, 1);

	// Same action from inside the patch view while asking about the selected file.
	const h2 = harness(t, { cwd });
	const opened2 = h2.run("");
	await waitOpen(h2);
	h2.key("?");
	await settle(opened2, "second draft question");
	assert.match(h2.drafts[0], /Please review this change in a\.txt/);

	const h3 = harness(t, { cwd });
	const opened3 = h3.run("");
	await waitOpen(h3);
	h3.key("\r");
	await waitDraw(h3, /\+TWO/);
	assert.match(h3.draw(), /\+TWO/);
	h3.key("?");
	await settle(opened3, "draft question from patch");
	assert.equal(h3.drafts.length, 1);
	assert.ok(h3.drafts[0].startsWith("Please review this change in a.txt (Working tree vs HEAD):"));
	assert.match(h3.drafts[0], /\+TWO/);
	assert.equal(h3.closed, 1);
});


test("? prefills an offered side editor and falls back to the main draft when unhandled", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd });
	const offers: string[] = [];
	const stop = offerSideEditor(h.pi, async (_ctx, draft) => {
		offers.push(draft);
		return true;
	});
	t.after(stop);
	h.draft("existing draft");
	const before = JSON.stringify(h.session.getEntries());
	const opened = h.run("");
	await waitOpen(h);
	h.key("?");
	await settle(opened, "side editor handoff");
	assert.equal(offers.length, 1);
	assert.ok(offers[0].startsWith("Please review this change in a.txt (Working tree vs HEAD):"));
	assert.match(offers[0], /\+TWO/);
	assert.equal(h.drafts.length, 0);
	assert.equal(h.closed, 1);
	assert.equal(JSON.stringify(h.session.getEntries()), before);

	const h2 = harness(t, { cwd });
	const stop2 = offerSideEditor(h2.pi, async () => false);
	t.after(stop2);
	const opened2 = h2.run("");
	await waitOpen(h2);
	h2.draft("keep me");
	h2.key("?");
	await settle(opened2, "fallback main draft");
	assert.equal(h2.drafts.length, 1);
	assert.ok(h2.drafts[0].startsWith("keep me\n\nPlease review this change in a.txt"));
	assert.match(h2.drafts[0], /\+TWO/);
	assert.equal(h2.closed, 1);
});

test("text mode and argument validation work without a TUI overlay", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd, mode: "rpc" });
	await h.run("text");
	assert.equal(h.customCalls, 0);
	assert.equal(h.notices.length, 1);
	const text = h.notices[0].text;
	assert.match(text, /Working tree vs HEAD/);
	assert.match(text, /files/);
	assert.match(text, /a\.txt/);
	assert.match(text, /untracked\.txt/);
	assert.match(text, /not attributed to the agent/);
	await h.run("staged");
	assert.equal(h.customCalls, 0);
	assert.match(h.notices[1].text, /Staged vs HEAD/);
	assert.match(h.notices[1].text, /staged\.txt/);
	await h.run("nonsense");
	assert.equal(h.notices[2].level, "warning");
	assert.match(h.notices[2].text, /Usage: \/diff/);

	const tui = harness(t, { cwd, rows: 24 });
	const opened = tui.run("staged");
	await waitOpen(tui);
	assert.match(tui.draw(), /Diff · Staged vs HEAD/);
	tui.key("q");
	await settle(opened, "close");
});

test("change_summary reports scope and includes a bounded patch only for a listed changed file", async t => {
	const cwd = changesFixture(t);
	const h = harness(t, { cwd });
	const summary = await h.tool!.execute("id", { mode: "working" }, undefined, undefined, h.toolCtx);
	const text = summary.content[0]?.type === "text" ? summary.content[0].text : "";
	assert.match(text, /Working tree vs HEAD/);
	assert.match(text, /a\.txt/);
	assert.match(text, /untracked\.txt/);
	assert.match(text, /not attributed to the agent/);
	assert.equal((summary.details as { patchIncluded: boolean }).patchIncluded, false);
	assert.equal((summary.details as { available: boolean }).available, true);

	const withPatch = await h.tool!.execute("id", { path: "./a.txt" }, undefined, undefined, h.toolCtx);
	const patchText = withPatch.content[0]?.type === "text" ? withPatch.content[0].text : "";
	assert.match(patchText, /--- Patch: a\.txt ---/);
	assert.match(patchText, /-two/);
	assert.match(patchText, /\+TWO/);
	assert.equal((withPatch.details as { path: string }).path, "a.txt");
	assert.equal((withPatch.details as { patchIncluded: boolean }).patchIncluded, true);

	const untracked = await h.tool!.execute("id", { path: "untracked.txt" }, undefined, undefined, h.toolCtx);
	const untrackedText = untracked.content[0]?.type === "text" ? untracked.content[0].text : "";
	assert.match(untrackedText, /\+surprise/);

	const staged = await h.tool!.execute("id", { mode: "staged" }, undefined, undefined, h.toolCtx);
	const stagedText = staged.content[0]?.type === "text" ? staged.content[0].text : "";
	assert.match(stagedText, /Staged vs HEAD/);
	assert.match(stagedText, /staged\.txt/);
	assert.doesNotMatch(stagedText, /untracked\.txt/);
	await assert.rejects(
		() => h.tool!.execute("id", { mode: "staged", path: "a.txt" }, undefined, undefined, h.toolCtx),
		/No changed file matches/,
	);

	for (const bad of ["../base.txt", "/etc/passwd", "base.txt", "a/../../x", ""]) {
		await assert.rejects(
			() => h.tool!.execute("id", { path: bad }, undefined, undefined, h.toolCtx),
			/repository-relative|No changed file matches/,
			`path should be rejected: ${bad}`,
		);
	}
});

test("change_summary truncates large patches and handles unavailable branch view", async t => {
	const cwd = makeRepo(t);
	write(cwd, "huge.txt", Array.from({ length: 1500 }, (_, i) => `line ${i} ${"padding ".repeat(4)}`).join("\n") + "\n");
	const h = harness(t, { cwd });
	const result = await h.tool!.execute("id", { path: "huge.txt" }, undefined, undefined, h.toolCtx);
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.match(text, /Empty repository|empty repository|empty tree/i);
	assert.match(text, /\[Patch truncated at the tool output limit/);
	assert.equal((result.details as { patchTruncated: boolean }).patchTruncated, true);
	assert.ok(Buffer.byteLength(text, "utf8") <= 50_000);

	const branch = await h.tool!.execute("id", { mode: "branch" }, undefined, undefined, h.toolCtx);
	const branchText = branch.content[0]?.type === "text" ? branch.content[0].text : "";
	assert.match(branchText, /No base branch found/);
	assert.equal((branch.details as { available: boolean }).available, false);
});
