import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand, SessionInfo, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import {
	readCitedMessage, registerSearch, searchSessionFiles,
	SEARCH_AGENT_FLAG, SEARCH_AGENT_TOOL, type SearchDeps,
} from "../src/search.ts";
import { createSearchPanel } from "../src/search-ui.ts";

const secrets = ["HIDDEN_REASONING", "ONLY_HIDDEN", "CUSTOM_ROLE_SECRET", "TOOL_ARG_SECRET", "TOOL_RESULT_SECRET", "SYSTEM_SECRET", "COMPACTION_SECRET", "CUSTOM_MESSAGE_SECRET", "BRANCH_SUMMARY_SECRET", "SECRET_IMAGE"];
const header = (id: string, cwd: string) => ({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd });
const user = (id: string, content: unknown, timestamp: string) => ({
	type: "message", id, parentId: null, timestamp,
	message: { role: "user", content, timestamp: Date.parse(timestamp) },
});
const assistant = (id: string, text: string, timestamp: string) => ({
	type: "message", id, parentId: null, timestamp,
	message: {
		role: "assistant", api: "fixture", provider: "local", model: "fixture", stopReason: "stop", timestamp: Date.parse(timestamp),
		content: [
			{ type: "thinking", thinking: "HIDDEN_REASONING", signature: "sig" },
			{ type: "text", text },
			{ type: "toolCall", id: "call", name: "bash", arguments: { command: "TOOL_ARG_SECRET" } },
		],
	},
});
const info = (path: string, cwd: string, modified: string, id: string): SessionInfo => ({
	path, id, cwd, created: new Date(modified), modified: new Date(modified), messageCount: 2, firstMessage: "fixture", allMessagesText: "fixture",
});

function writeSession(dir: string, file: string, lines: unknown[], trailingNewline = true) {
	const path = join(dir, file);
	const text = lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + (trailingNewline ? "\n" : "");
	writeFileSync(path, text);
	return path;
}

function fixtures(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const longText = "Visible project alpha answer " + "detail ".repeat(30) + "END_VISIBLE_MARKER";
	const project = writeSession(dir, "project.jsonl", [
		header("project", "/work/project"),
		user("u1", "First project alpha question", "2026-01-01T00:00:01.000Z"),
		assistant("a1", longText, "2026-01-01T00:00:02.000Z"),
		{ type: "message", id: "tool", parentId: null, timestamp: "2026-01-01T00:00:03.000Z", message: { role: "toolResult", toolCallId: "call", toolName: "bash", content: [{ type: "text", text: "TOOL_RESULT_SECRET" }], isError: false, timestamp: 3 } },
		{ type: "message", id: "sys", parentId: null, timestamp: "2026-01-01T00:00:04.000Z", message: { role: "system", content: "SYSTEM_SECRET", timestamp: 4 } },
		{ type: "message", id: "hidden-only", parentId: null, timestamp: "2026-01-01T00:00:04.100Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "ONLY_HIDDEN", signature: "sig" }], timestamp: 4 } },
		{ type: "message", id: "custom-role", parentId: null, timestamp: "2026-01-01T00:00:04.200Z", message: { role: "custom", content: "CUSTOM_ROLE_SECRET", timestamp: 4 } },
		{ type: "message", id: "image-only", parentId: null, timestamp: "2026-01-01T00:00:04.300Z", message: { role: "user", content: [{ type: "image", data: "SECRET_IMAGE", mimeType: "image/png" }], timestamp: 4 } },
		{ type: "custom_message", id: "custom", parentId: null, timestamp: "2026-01-01T00:00:05.000Z", customType: "fixture", content: "CUSTOM_MESSAGE_SECRET", display: false },
		{ type: "compaction", id: "compact", parentId: null, timestamp: "2026-01-01T00:00:06.000Z", summary: "COMPACTION_SECRET", firstKeptEntryId: "u1" },
		{ type: "branch_summary", id: "branch", parentId: null, timestamp: "2026-01-07T00:00:00.000Z", summary: "BRANCH_SUMMARY_SECRET", fromId: "u1" },
		user("u2", [{ type: "text", text: "CJK 秘密 alpha with \x1b[31mcolor\x1b[0m and a+b.*" }, { type: "image", data: "SECRET_IMAGE", mimeType: "image/png" }], "2026-01-01T00:00:07.000Z"),
	]);
	const older = writeSession(dir, "older.jsonl", [
		header("older", "/work/project"),
		user("u3", "Older alpha project note", "2026-01-01T00:00:08.000Z"),
	], false);
	const other = writeSession(dir, "other.jsonl", [
		header("other", "/other/project"),
		user("u4", "Other project alpha secret", "2026-01-01T00:00:09.000Z"),
		assistant("a4", "Other project alpha answer", "2026-01-01T00:00:10.000Z"),
	]);
	const sessions = [info(project, "/work/project", "2026-01-03T00:00:00.000Z", "project"), info(older, "/work/project", "2026-01-01T00:00:00.000Z", "older")];
	const allSessions = [...sessions, info(other, "/other/project", "2026-01-02T00:00:00.000Z", "other")];
	return { dir, project, older, other, sessions, allSessions };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 25));

function installHarness(options: {
	list?: SessionInfo[]; all?: SessionInfo[]; mode?: "tui" | "rpc" | "print";
	confirm?: boolean; flag?: boolean; worker?: boolean; onList?: () => void; onConfirm?: () => void;
} = {}) {
	const mode = options.mode ?? "tui";
	const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
	const flags = new Map<string, boolean>();
	const calls = {
		list: [] as { cwd: string; dir?: string; signal?: AbortSignal }[],
		listAll: [] as { dir?: string; signal?: AbortSignal }[],
		confirms: [] as { title: string; message: string }[],
		notices: [] as { text: string; level: string }[],
		switched: 0,
	};
	let flagValue = options.flag ?? false;
	let cwd = "/work/project";
	let sessionId = "session-1";
	let ctxSignal: AbortSignal | undefined;
	const pi = {
		on(event: string, handler: (...args: unknown[]) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, command);
		},
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		registerFlag(name: string, config: { default?: boolean | string }) { flags.set(name, Boolean(config.default)); },
		getFlag(name: string) { return name === SEARCH_AGENT_FLAG ? flagValue : flags.get(name); },
	} as unknown as ExtensionAPI;
	const deps: SearchDeps = {
		async list(cwd, dir, signal) { calls.list.push({ cwd, dir, signal }); options.onList?.(); return options.list ?? []; },
		async listAll(dir, signal) { calls.listAll.push({ dir, signal }); return options.all ?? []; },
	};
	const envKeys = ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"] as const;
	const savedEnv = envKeys.map(key => process.env[key]);
	try {
		process.env.PI_AGENT_ROLE = options.worker ? "worker" : "";
		process.env.PI_SUBAGENT_ID = "";
		process.env.PI_SWARM_MEMBER = "";
		registerSearch(pi, deps);
	} finally {
		for (let i = 0; i < envKeys.length; i++) {
			if (savedEnv[i] === undefined) delete process.env[envKeys[i]];
			else process.env[envKeys[i]] = savedEnv[i];
		}
	}
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let overlay: { render(width: number): string[]; handleInput?(data: string): void; handleMouse?(event: unknown): unknown } | undefined;
	let overlayOptions: unknown;
	let overlayClosed = 0;
	const ui = {
		notify(text: string, level = "info") { calls.notices.push({ text, level }); },
		confirm(title: string, message: string) {
			calls.confirms.push({ title, message });
			options.onConfirm?.();
			return Promise.resolve(options.confirm ?? false);
		},
		custom(factory: (...args: unknown[]) => unknown, customOptions: unknown) {
			overlayOptions = customOptions;
			return new Promise(resolve => {
				overlay = factory(
					{ terminal: { rows: 24 }, requestRender() {} },
					theme, keys,
					(value: unknown) => { overlayClosed++; resolve(value); },
				) as typeof overlay;
			});
		},
	};
	const ctx = {
		mode, hasUI: mode !== "print", get cwd() { return cwd; },
		sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "/sessions/current", getCustomSessionDir: () => undefined },
		ui, get signal() { return ctxSignal; },
		async switchSession() { calls.switched++; throw new Error("search must not switch sessions"); },
	} as unknown as ExtensionCommandContext;
	const emit = (event: string, payload: unknown = {}) => {
		for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
	};
	const run = (args: string) => {
		const command = commands.get("recall");
		assert.ok(command, "search command should be registered");
		return command.handler(args, ctx);
	};
	const callTool = async (name: string, args: unknown, signal?: AbortSignal) => {
		const tool = tools.get(name);
		assert.ok(tool, `${name} should be registered`);
		const result = await tool.execute("call-1", args as never, signal, undefined, ctx as never);
		const part = result.content[0];
		assert.equal(part?.type, "text");
		return { json: JSON.parse(part.text), isError: result.isError === true, raw: part.text };
	};
	return {
		commands, tools, handlers, flags, calls, ctx, emit, run, callTool,
		setCwd(value: string) { cwd = value; },
		setSessionId(value: string) { sessionId = value; },
		setSignal(value: AbortSignal | undefined) { ctxSignal = value; },
		overlay: () => overlay,
		overlayOptions: () => overlayOptions,
		overlayClosed: () => overlayClosed,
		setFlag: (value: boolean) => { flagValue = value; },
		key: (data: string) => overlay!.handleInput!(data),
		draw: (width = 90) => overlay!.render(width).map(stripTerminalSequences).join("\n"),
	};
}

test("searchSessionFiles streams visible user/assistant text with citations, no writes and bounded new UTF-8 lines", async (t) => {
	const f = fixtures(t);
	const before = [readFileSync(f.project, "utf8"), readFileSync(f.older, "utf8")];
	const result = await searchSessionFiles(f.sessions.map(s => ({ path: s.path, id: s.id, cwd: s.cwd, modified: s.modified })), { query: "alpha", limit: 10 });
	assert.deepEqual(result.hits.map(hit => hit.entryId), ["u2", "a1", "u1", "u3"]);
	assert.deepEqual(result.hits.map(hit => hit.role), ["user", "assistant", "user", "user"]);
	assert.equal(result.hits[0].path, f.project);
	assert.equal(result.hits[3].path, f.older);
	assert.match(result.hits[0].snippet, /CJK 秘密 alpha with color and a\+b\.\*/);
	assert.doesNotMatch(JSON.stringify(result), /\x1b|HIDDEN_REASONING|ONLY_HIDDEN|CUSTOM_ROLE_SECRET|TOOL_ARG_SECRET|TOOL_RESULT_SECRET|SYSTEM_SECRET|COMPACTION_SECRET|CUSTOM_MESSAGE_SECRET|BRANCH_SUMMARY_SECRET|SECRET_IMAGE/);
	assert.deepEqual((await searchSessionFiles(f.sessions, { query: "a+b.*" })).hits.map(hit => hit.entryId), ["u2"]);
	for (const secret of secrets) assert.equal((await searchSessionFiles(f.sessions, { query: secret })).hits.length, 0, secret);
	assert.equal(readFileSync(f.project, "utf8"), before[0]);
	assert.equal(readFileSync(f.older, "utf8"), before[1]);
	const cited = await readCitedMessage(f.project, "a1");
	assert.match(cited?.text ?? "", /END_VISIBLE_MARKER$/);
	assert.equal(await readCitedMessage(f.project, "missing"), undefined);

	// A multi-byte character split across the 64 KiB read boundary still decodes.
	const dir = mkdtempSync(join(tmpdir(), "pi-search-utf8-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const build = (pad: number) => JSON.stringify({
		type: "message", id: "utf8", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: "a".repeat(pad) + "秘密 cross boundary" },
	});
	const base = build(0);
	const pad = 65535 - Buffer.byteLength(base.slice(0, base.indexOf("秘密")));
	const utf8Line = build(pad);
	assert.equal(Buffer.byteLength(utf8Line.slice(0, utf8Line.indexOf("秘密"))), 65535);
	const utf8 = writeSession(dir, "utf8.jsonl", [header("utf8", "/work/project"), "{broken json", utf8Line], false);
	const found = await searchSessionFiles([{ path: utf8, modified: 1 }], { query: "秘密 cross boundary" });
	assert.deepEqual(found.hits.map(hit => hit.entryId), ["utf8"]);
	assert.equal(found.truncated, false);
});

test("search bounds result count, line size, file/total bytes, skips unreadable files and cancels", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-bounds-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const long = "x".repeat(2000);
	const path = writeSession(dir, "bounds.jsonl", [
		header("bounds", "/work/project"),
		user("m1", "alpha one", "2026-01-01T00:00:01.000Z"),
		user("m2", "alpha two", "2026-01-01T00:00:02.000Z"),
		user("m3", "alpha three", "2026-01-01T00:00:03.000Z"),
		user("huge", "alpha " + long, "2026-01-01T00:00:04.000Z"),
		user("m4", "alpha four", "2026-01-01T00:00:05.000Z"),
	]);
	const limited = await searchSessionFiles([{ path, modified: 5 }, { path: join(dir, "missing.jsonl"), modified: 6 }], {
		query: "alpha", limit: 2, maxLineBytes: 500,
	});
	assert.deepEqual(limited.hits.map(hit => hit.entryId), ["m4", "m3"]);
	assert.equal(limited.limited, true);
	assert.equal(limited.truncated, true);
	assert.equal(limited.filesScanned, 1);
	assert.equal(limited.filesSkipped, 1);
	assert.doesNotMatch(JSON.stringify(limited.hits), /xxxxxxxxxx/);

	const content = readFileSync(path, "utf8");
	const cutPath = writeSession(dir, "cut.jsonl", [
		header("cut", "/work/project"),
		user("c1", "alpha first", "2026-01-01T00:00:01.000Z"),
		user("c2", "alpha second", "2026-01-01T00:00:02.000Z"),
	]);
	const cutText = readFileSync(cutPath, "utf8");
	assert.ok(content.length > 0);
	const cut = await searchSessionFiles([{ path: cutPath, modified: 1 }], {
		query: "alpha", maxFileBytes: Buffer.byteLength(cutText.slice(cutText.indexOf("alpha first"))),
	});
	assert.deepEqual(cut.hits.map(hit => hit.entryId), ["c2"]);
	assert.equal(cut.truncated, true);
	const total = await searchSessionFiles([{ path: cutPath, modified: 2 }, { path: cutPath, modified: 1 }], {
		query: "alpha", maxTotalBytes: 10,
	});
	assert.equal(total.hits.length, 0);
	assert.equal(total.limited, true);
	assert.equal(total.truncated, true);

	const controller = new AbortController();
	controller.abort();
	await assert.rejects(searchSessionFiles([{ path: cutPath }], { query: "alpha", signal: controller.signal }), error => (error as Error).name === "AbortError");
	const live = new AbortController();
	const pending = searchSessionFiles([{ path: cutPath }], { query: "alpha", signal: live.signal });
	live.abort();
	await assert.rejects(pending, error => (error as Error).name === "AbortError");
});

test("search command defaults to this project, cites path/id, requires no session mutation and rejects usage", async (t) => {
	const f = fixtures(t);
	const before = readFileSync(f.project, "utf8");
	const h = installHarness({ list: [...f.sessions, f.allSessions[2]], all: f.allSessions, mode: "rpc" });
	await h.run("alpha");
	assert.deepEqual(h.calls.list, [{ cwd: "/work/project", dir: "/sessions/current", signal: undefined }]);
	assert.equal(h.calls.listAll.length, 0);
	assert.equal(h.calls.confirms.length, 0);
	assert.equal(h.calls.notices.length, 1);
	assert.equal(h.calls.notices[0].level, "info");
	const report = h.calls.notices[0].text;
	assert.match(report, /Search · 4 matches for "alpha" in this project \(newest first\)/);
	assert.match(report, new RegExp(`\\[u2\\] User .*CJK 秘密 alpha`));
	assert.ok(report.includes(f.project));
	assert.match(report, /\[a1\] Assistant/);
	assert.doesNotMatch(report, /Other project|HIDDEN_REASONING|TOOL_RESULT_SECRET/);
	for (const secret of secrets) assert.equal(report.includes(secret), false, secret);
	assert.equal(readFileSync(f.project, "utf8"), before);
	assert.equal(h.calls.switched, 0);

	await h.run("   ");
	await h.run("--all");
	assert.equal(h.calls.notices[1].level, "warning");
	assert.match(h.calls.notices[1].text, /Usage: \/recall/);
	assert.equal(h.calls.list.length, 1);
	assert.equal(h.calls.listAll.length, 0);
});

test("--all asks first, refuses without UI, then searches other projects only after confirmation", async (t) => {
	const f = fixtures(t);
	const declined = installHarness({ list: f.sessions, all: f.allSessions, mode: "rpc", confirm: false });
	await declined.run("--all alpha");
	assert.equal(declined.calls.confirms.length, 1);
	assert.match(declined.calls.confirms[0].title, /all projects/i);
	assert.match(declined.calls.confirms[0].message, /alpha/);
	assert.match(declined.calls.confirms[0].message, /never changed/);
	assert.equal(declined.calls.listAll.length, 0);
	assert.match(declined.calls.notices.at(-1)!.text, /No other projects were read/);
	assert.doesNotMatch(JSON.stringify(declined.calls.notices), /Other project alpha/);

	const headless = installHarness({ list: f.sessions, all: f.allSessions, mode: "print", confirm: true });
	const stderr: string[] = [];
	const spy = t.mock.method(process.stderr, "write", (text: string) => { stderr.push(text); return true; });
	try { await headless.run("--all alpha"); } finally { spy.mock.restore(); }
	assert.equal(headless.calls.confirms.length, 0);
	assert.equal(headless.calls.listAll.length, 0);
	assert.match(stderr.join(""), /confirmation/);

	const accepted = installHarness({ list: f.sessions, all: f.allSessions, mode: "rpc", confirm: true });
	await accepted.run("--all alpha");
	assert.equal(accepted.calls.confirms.length, 1);
	assert.equal(accepted.calls.listAll.length, 1);
	assert.equal(accepted.calls.listAll[0].dir, undefined);
	assert.equal(accepted.calls.list.length, 0);
	const report = accepted.calls.notices[0].text;
	assert.match(report, /in all projects/);
	assert.match(report, /\[u4\] User .*Other project alpha secret/);
	assert.ok(report.includes(f.other));
	assert.equal(report.includes("/sessions/current"), false);
	for (const secret of secrets) assert.equal(report.includes(secret), false, secret);
});

test("TUI results offer Enter to view the exact cited message without switching or mutating", async (t) => {
	const f = fixtures(t);
	const before = [readFileSync(f.project, "utf8"), readFileSync(f.older, "utf8")];
	const h = installHarness({ list: f.sessions, all: f.allSessions, mode: "tui" });
	const running = h.run("alpha");
	await settle();
	assert.ok(h.overlay(), "expected search results overlay");
	assert.deepEqual(h.overlayOptions(), { overlay: true, overlayOptions: { width: 100, margin: 1 } });
	const view = h.draw(90);
	assert.match(view, /Search · This project · 4 matches/);
	assert.match(view, new RegExp(`\\[u2\\] User .*CJK 秘密 alpha`));
	assert.ok(view.includes(f.project));
	assert.doesNotMatch(view, /Other project|HIDDEN_REASONING|TOOL_RESULT_SECRET/);
	for (const secret of secrets) assert.equal(view.includes(secret), false, secret);
	for (const width of [1, 20, 40, 90]) assertFits(h.overlay()!.render(width), width);

	// Open the exact cited message (the long assistant answer), not just the snippet.
	h.key("\x1b[B");
	h.key("\r");
	await settle();
	const preview = h.draw(90).replace(/\s+/g, " ");
	assert.match(preview, /Search · Message · \[a1\]/);
	assert.match(preview, /Visible project alpha answer/);
	assert.match(preview, /END_VISIBLE_MARKER/);
	assert.doesNotMatch(h.draw(90), /HIDDEN_REASONING|TOOL_ARG_SECRET|TOOL_RESULT_SECRET/);
	for (const width of [1, 20, 40, 90]) assertFits(h.overlay()!.render(width), width);
	h.key("\x1b");
	await settle();
	assert.match(h.draw(90), /Search · This project · 4 matches/);
	h.key("\x1b");
	await running;
	assert.equal(h.overlayClosed(), 1);
	assert.equal(h.calls.switched, 0);
	assert.deepEqual([readFileSync(f.project, "utf8"), readFileSync(f.older, "utf8")], before);

	// Lifecycle: shutdown closes an open view.
	const second = installHarness({ list: f.sessions, all: f.allSessions, mode: "tui" });
	const pending = second.run("alpha");
	await settle();
	assert.ok(second.overlay());
	second.emit("session_shutdown");
	await pending;
	assert.equal(second.overlayClosed(), 1);
});

test("TUI marks results as partial when files are skipped or results are capped", async (t) => {
	const f = fixtures(t);
	const missing = info(join(f.dir, "missing.jsonl"), "/work/project", "2026-01-04T00:00:00.000Z", "missing");
	const skipped = installHarness({ list: [missing, ...f.sessions], all: f.allSessions, mode: "tui" });
	const skippedRun = skipped.run("alpha");
	await settle();
	assert.match(skipped.draw(90), /Search · partial · This project · 4 matches/);
	skipped.key("\x1b");
	await skippedRun;

	const dir = mkdtempSync(join(tmpdir(), "pi-search-partial-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const many = writeSession(dir, "many.jsonl", [
		header("many", "/work/project"),
		...Array.from({ length: 45 }, (_, i) => user(`m${i}`, `alpha many ${i}`, `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`)),
	]);
	const capped = installHarness({ list: [info(many, "/work/project", "2026-01-05T00:00:00.000Z", "many")], all: [], mode: "tui" });
	const cappedRun = capped.run("alpha");
	await settle();
	assert.match(capped.draw(90), /Search · partial · This project · 40 matches/);
	capped.key("\x1b");
	await cappedRun;
});

test("project-scoped recall and agent search fail closed when context, session or cancellation changes during listing", async (t) => {
	const f = fixtures(t);
	const collided = [...f.sessions, f.allSessions[2]];
	const tui = installHarness({ list: collided, all: f.allSessions, mode: "tui", onList() { tui.setCwd("/other/project"); } });
	await tui.run("alpha");
	assert.equal(tui.overlay(), undefined);
	assert.deepEqual(tui.calls.notices, []);
	assert.deepEqual(tui.calls.list, [{ cwd: "/work/project", dir: "/sessions/current", signal: undefined }]);

	for (const scenario of ["session", "tree", "shutdown"] as const) {
		let h!: ReturnType<typeof installHarness>;
		h = installHarness({ list: collided, all: f.allSessions, mode: "rpc", onList() {
			if (scenario === "session") h.setSessionId("session-2");
			else if (scenario === "tree") h.emit("session_tree");
			else h.emit("session_shutdown");
		} });
		await h.run("alpha");
		assert.deepEqual(h.calls.notices, [], scenario);
		assert.doesNotMatch(JSON.stringify(h.calls.notices), /CJK|Other project/);
	}

	const abort = new AbortController();
	const cancelled = installHarness({ list: collided, all: f.allSessions, mode: "rpc", onList() { abort.abort(); } });
	cancelled.setSignal(abort.signal);
	await cancelled.run("alpha");
	assert.deepEqual(cancelled.calls.notices, [{ text: "Search cancelled.", level: "warning" }]);
	assert.doesNotMatch(JSON.stringify(cancelled.calls.notices), /CJK|Other project/);

	const staleAll = installHarness({ list: f.sessions, all: f.allSessions, mode: "rpc", confirm: true,
		onConfirm() { staleAll.setSessionId("session-2"); } });
	await staleAll.run("--all alpha");
	assert.equal(staleAll.calls.confirms.length, 1);
	assert.equal(staleAll.calls.listAll.length, 0);
	assert.deepEqual(staleAll.calls.notices, []);

	const confirmAbort = new AbortController();
	const cancelledAll = installHarness({ list: f.sessions, all: f.allSessions, mode: "rpc", confirm: true,
		onConfirm() { confirmAbort.abort(); } });
	cancelledAll.setSignal(confirmAbort.signal);
	await cancelledAll.run("--all alpha");
	assert.equal(cancelledAll.calls.listAll.length, 0);
	assert.deepEqual(cancelledAll.calls.notices, [{ text: "Search cancelled.", level: "warning" }]);

	for (const scenario of ["cwd", "tree"] as const) {
		let agent!: ReturnType<typeof installHarness>;
		agent = installHarness({ list: collided, all: f.allSessions, mode: "tui", onList() {
			if (scenario === "cwd") agent.setCwd("/other/project");
			else agent.emit("session_tree");
		} });
		agent.setFlag(true);
		agent.emit("session_start");
		const result = await agent.callTool(SEARCH_AGENT_TOOL, { query: "alpha" });
		assert.equal(result.isError, true, scenario);
		assert.deepEqual(result.json, { error: "Saved session search was cancelled." }, scenario);
		assert.doesNotMatch(result.raw, /CJK|Other project|alpha/);
	}

	const toolAbort = new AbortController();
	const agentCancel = installHarness({ list: collided, all: f.allSessions, mode: "tui", onList() { toolAbort.abort(); } });
	agentCancel.setFlag(true);
	agentCancel.emit("session_start");
	await assert.rejects(agentCancel.callTool(SEARCH_AGENT_TOOL, { query: "alpha" }, toolAbort.signal),
		error => (error as Error).name === "AbortError");
});

test("short search overlays keep the selected hit title visible", () => {
	const hits = [
		{ path: "/sessions/a.jsonl", entryId: "e1", role: "user" as const, snippet: "first alpha" },
		{ path: "/sessions/a.jsonl", entryId: "e2", role: "assistant" as const, snippet: "second beta" },
	];
	const ui = createSearchPanel({
		hits, query: "alpha", allProjects: false, theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		height: () => 4, redraw() {}, done() {}, read: async () => undefined,
	});
	let lines = ui.render(80);
	assertFits(lines, 80, 4);
	let text = lines.map(stripTerminalSequences).join("\n");
	assert.match(text, /› \[e1\] User — first alpha/);
	assert.doesNotMatch(text, /\[e2\]/);
	ui.handleInput!("\x1b[B");
	lines = ui.render(80);
	assertFits(lines, 80, 4);
	text = lines.map(stripTerminalSequences).join("\n");
	assert.match(text, /› \[e2\] Assistant — second beta/);
	assert.doesNotMatch(text, /\[e1\]/);
});

test("agent search is off by default, explicit opt-in searches only this project and validates bounds", async (t) => {
	const f = fixtures(t);
	const collided = [...f.sessions, f.allSessions[2]];
	const off = installHarness({ list: collided, all: f.allSessions, mode: "tui" });
	assert.equal(off.tools.size, 0);
	assert.equal(off.flags.get(SEARCH_AGENT_FLAG), false);

	const h = installHarness({ list: collided, all: f.allSessions, mode: "tui" });
	h.setFlag(true);
	h.emit("session_start");
	assert.deepEqual([...h.tools.keys()], [SEARCH_AGENT_TOOL]);
	const result = await h.callTool(SEARCH_AGENT_TOOL, { query: "alpha", limit: 2 });
	assert.equal(result.isError, false);
	assert.equal(result.json.scope, "current-project");
	assert.equal(result.json.shown, 2);
	assert.equal(result.json.limited, true);
	assert.deepEqual(result.json.hits.map((hit: { entryId: string }) => hit.entryId), ["u2", "a1"]);
	assert.equal(result.json.hits[0].path, f.project);
	assert.equal(result.json.hits[0].role, "user");
	assert.ok(result.json.hits[0].timestamp);
	assert.equal(h.calls.list.length, 1);
	assert.equal(h.calls.listAll.length, 0);
	for (const secret of secrets) assert.equal(result.raw.includes(secret), false, secret);
	assert.doesNotMatch(result.raw, /Other project|Other project alpha/);

	const other = await h.callTool(SEARCH_AGENT_TOOL, { query: "Other project alpha" });
	assert.equal(other.isError, false);
	assert.equal(other.json.shown, 0);
	const blank = await h.callTool(SEARCH_AGENT_TOOL, { query: "   " });
	assert.equal(blank.isError, true);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(h.callTool(SEARCH_AGENT_TOOL, { query: "alpha" }, controller.signal), error => (error as Error).name === "AbortError");

	const worker = installHarness({ worker: true, flag: true });
	assert.equal(worker.commands.size, 0);
	assert.equal(worker.tools.size, 0);
	assert.equal(worker.handlers.size, 0);
});
