import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand, SessionInfo } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { listSummaries, readVisiblePreview, registerSessions, type SessionPreviewMessage, type SessionsDeps } from "../src/sessions.ts";
import { saveSessionPrefs } from "../src/session-prefs.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));

function info(overrides: Partial<SessionInfo> & { path: string }): SessionInfo {
	return {
		id: overrides.path.split("/").pop()!.replace(".jsonl", ""),
		cwd: "/work/project",
		created: new Date("2024-01-01T00:00:00Z"),
		modified: new Date("2024-01-02T00:00:00Z"),
		messageCount: 2,
		firstMessage: "First message",
		allMessagesText: "reserved",
		...overrides,
	};
}

function noWorker(t: { mock: { property(target: object, key: string, value: unknown): void } }, extra: Record<string, string> = {}) {
	t.mock.property(process, "env", {
		...process.env,
		PI_AGENT_ROLE: "",
		PI_SUBAGENT_ID: "",
		PI_SWARM_MEMBER: "",
		...extra,
	});
}

function tempAgentDir(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-sessions-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "agent");
}

function installHarness(current: SessionInfo[], all: SessionInfo[], previews: Record<string, SessionPreviewMessage[]>, failing = new Set<string>(), onList?: () => void) {
	const calls = {
		list: [] as { cwd: string; dir: string | undefined }[],
		listAll: 0,
		preview: [] as string[],
	};
	const deps: SessionsDeps = {
		async list(cwd, dir) { calls.list.push({ cwd, dir }); onList?.(); return current; },
		async listAll() { calls.listAll++; return all; },
		preview(path) {
			calls.preview.push(path);
			if (failing.has(path)) throw new Error("cannot read");
			return previews[path] ?? [];
		},
	};
	let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
	const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
	const pi = {
		on(event: string, handler: (...args: unknown[]) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			assert.equal(name, "sessions");
			command = options;
		},
		registerTool() { throw new Error("sessions registers no model tool"); },
	} as unknown as ExtensionAPI;
	registerSessions(pi, deps);
	assert.ok(command);
	return {
		calls, command: command!, emit(event: string, payload: unknown = {}) {
			for (const handler of handlers.get(event) ?? []) handler(payload);
		},
	};
}

function createUi(confirmResult = false) {
	const notices: { text: string; level: string }[] = [];
	const confirms: { title: string; message: string }[] = [];
	const inputs: { title: string; placeholder?: string }[] = [];
	const switches: string[] = [];
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let confirm = confirmResult;
	let inputResult: string | undefined;
	let rows = 24;
	let cwd = "/work/project";
	let sessionId = "session-1";
	let signal: AbortSignal | undefined;
	let opened: { component: Record<string, unknown> & { render(width: number): string[]; handleInput(data: string): void }; options: unknown } | undefined;
	const ui = {
		notify(text: string, level = "info") { notices.push({ text, level }); },
		confirm(title: string, message: string) { confirms.push({ title, message }); return Promise.resolve(confirm); },
		input(title: string, placeholder?: string) { inputs.push({ title, placeholder }); return Promise.resolve(inputResult); },
		custom(factory: (...args: unknown[]) => unknown, options: unknown) {
			return new Promise(resolve => {
				const component = factory(
					{ terminal: { get rows() { return rows; } }, requestRender() {} },
					theme,
					keys,
					(value: unknown) => { resolve(value); },
				) as typeof opened extends { component: infer C } ? C : never;
				opened = { component, options };
			});
		},
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		get cwd() { return cwd; },
		sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "/sessions/current" },
		ui,
		get signal() { return signal; },
		async switchSession(path: string) { switches.push(path); return { cancelled: false }; },
	} as unknown as ExtensionCommandContext;
	return { ctx, ui, notices, confirms, inputs, switches, setConfirm(value: boolean) { confirm = value; },
		setInput(value: string | undefined) { inputResult = value; }, setRows(value: number) { rows = value; },
		setCwd(value: string) { cwd = value; }, setSessionId(value: string) { sessionId = value; },
		setSignal(value: AbortSignal | undefined) { signal = value; }, opened: () => opened };
}

async function start(command: ReturnType<typeof installHarness>["command"], ui: ReturnType<typeof createUi>, args = "") {
	const promise = Promise.resolve(command.handler(args, ui.ctx));
	await flush();
	const opened = ui.opened();
	assert.ok(opened, "expected overlay to open");
	return { promise, component: opened.component, options: opened.options };
}

function draw(component: { render(width: number): string[] }, width = 90) {
	return stripTerminalSequences(component.render(width).map(line => line).join("\n"));
}

test("listing only projects bounded metadata for a large session and does not retain the transcript", async t => {
	const dir = tempAgentDir(t);
	mkdirSync(dir);
	const path = join(dir, "large.jsonl");
	writeFileSync(path, [
		{ type: "session", id: "s", cwd: dir },
		{ type: "message", message: { role: "user", content: "first" } },
		{ type: "message", message: { role: "assistant", content: "private".repeat(100000) } },
		{ type: "session_info", name: "renamed" },
	].map(e => JSON.stringify(e)).join("\n"));
	const [summary] = await listSummaries(dir, dir);
	assert.equal(summary.firstMessage, "first");
	assert.equal(summary.name, "renamed");
	assert.equal(summary.messageCount, -1);
	assert.equal(summary.allMessagesText, "");
	await assert.rejects(listSummaries(dir, dir, AbortSignal.abort()), /abort/i);
});

test("readVisiblePreview reads only visible active-branch text and never writes the fixture", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sessions-preview-"));
	try {
		const path = join(dir, "fixture.jsonl");
		const assistant = (text: string, extra: unknown[] = []) => ({
			role: "assistant",
			content: [{ type: "thinking", thinking: "hidden reasoning secret", signature: "sig" }, { type: "text", text }, ...extra],
			api: "fixture", provider: "local", model: "fixture", stopReason: "stop", timestamp: 2,
		});
		const lines = [
			{ type: "session", version: 3, id: "s1", timestamp: "2024-01-01T00:00:00.000Z", cwd: "/work/project" },
			{ type: "message", id: "u1", parentId: null, timestamp: "2024-01-01T00:00:01.000Z", message: { role: "user", content: "First visible but dropped", timestamp: 1 } },
			{ type: "message", id: "a1", parentId: "u1", timestamp: "2024-01-01T00:00:02.000Z", message: assistant("Answer one", [{ type: "toolCall", id: "c", name: "bash", arguments: { command: "cat /secret" } }]) },
			{ type: "message", id: "old", parentId: "a1", timestamp: "2024-01-01T00:00:03.000Z", message: { role: "user", content: "Old branch secret", timestamp: 3 } },
			{ type: "message", id: "u2", parentId: "a1", timestamp: "2024-01-01T00:00:04.000Z", message: { role: "user", content: "Second \x1b[31mvisible\x1b[0m\x1b[2J 秘密", timestamp: 4 } },
			{ type: "message", id: "a2", parentId: "u2", timestamp: "2024-01-01T00:00:05.000Z", message: assistant("Answer two") },
			{ type: "message", id: "tool", parentId: "a2", timestamp: "2024-01-01T00:00:06.000Z", message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "tool result secret" }], isError: false, timestamp: 6 } },
			{ type: "message", id: "u3", parentId: "tool", timestamp: "2024-01-01T00:00:07.000Z", message: { role: "user", content: [{ type: "text", text: "Third visible" }], timestamp: 7 } },
			{ type: "message", id: "a3", parentId: "u3", timestamp: "2024-01-01T00:00:08.000Z", message: assistant("Visible fifth 秘密") },
			{ type: "message", id: "u4", parentId: "a3", timestamp: "2024-01-01T00:00:09.000Z", message: { role: "user", content: "Final question", timestamp: 9 } },
		];
		// Deliberately no trailing newline: readVisiblePreview must not repair or write the file.
		const content = lines.map(line => JSON.stringify(line)).join("\n");
		writeFileSync(path, content);
		const preview = await readVisiblePreview(path);
		assert.deepEqual(preview, [
			{ role: "user", text: "Second visible 秘密" },
			{ role: "assistant", text: "Answer two" },
			{ role: "user", text: "Third visible" },
			{ role: "assistant", text: "Visible fifth 秘密" },
			{ role: "user", text: "Final question" },
		]);
		assert.equal(readFileSync(path, "utf8"), content);
		assert.deepEqual(await readVisiblePreview(path, 2), [
			{ role: "assistant", text: "Visible fifth 秘密" },
			{ role: "user", text: "Final question" },
		]);
		const dumped = JSON.stringify(preview);
		assert.doesNotMatch(dumped, /hidden reasoning|tool result secret|Old branch secret|cat \/secret|First visible/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sessions browser searches summaries, previews only on request, persists pins and fits narrow screens", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const prefsFile = join(agentDir, "history-sessions.json");
	const current = [
		info({ path: "/sessions/old.jsonl", firstMessage: "Old work", modified: new Date("2024-01-01T00:00:00Z"), messageCount: 1 }),
		info({ path: "/sessions/new.jsonl", firstMessage: "Latest \x1b[31mquestion\x1b[0m\x1b[2J", modified: new Date("2024-03-03T00:00:00Z"), messageCount: 3 }),
		info({ path: "/sessions/alpha.jsonl", name: "Alpha 计划", firstMessage: "alpha first", modified: new Date("2024-02-02T00:00:00Z"), messageCount: 5 }),
		info({ path: "/sessions/bad.jsonl", firstMessage: "Broken preview", modified: new Date("2023-12-01T00:00:00Z") }),
	];
	const h = installHarness(current, current, {
		"/sessions/alpha.jsonl": [
			{ role: "user", text: "User visible α" },
			{ role: "assistant", text: "Assistant visible β\nsecond line" },
		],
		"/sessions/new.jsonl": [{ role: "assistant", text: "Newest preview" }],
	}, new Set(["/sessions/bad.jsonl"]));
	const ui = createUi();
	const { promise, component, options } = await start(h.command, ui);
	assert.deepEqual(h.calls.list, [{ cwd: "/work/project", dir: "/sessions/current" }]);
	assert.equal(h.calls.listAll, 0);
	assert.equal(h.calls.preview.length, 0);
	assert.deepEqual(options, { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });

	component.focused = true;
	const wide = draw(component, 90);
	assert.match(wide, /Sessions · 4/);
	assert.match(wide, /Latest question/);
	assert.doesNotMatch(wide, /\x1b\[2J/);
	assert.ok(wide.indexOf("Latest question") < wide.indexOf("Alpha 计划")); // recent order
	assert.ok(wide.indexOf("Alpha 计划") < wide.indexOf("Old work"));
	assert.match(wide, /3 msg/);
	for (const height of [3, 8, 24]) {
		ui.setRows(height + 2);
		for (const width of [1, 7, 8, 16, 24, 43, 96]) {
			const lines = component.render(width);
			assertFits(lines, width, height);
		}
	}
	ui.setRows(24);

	// Search titles / first messages; preview only on Enter.
	for (const char of "Alpha") component.handleInput(char);
	let text = draw(component, 90);
	assert.match(text, /Sessions · 1/);
	assert.match(text, /Alpha 计划/);
	assert.doesNotMatch(text, /Old work/);
	component.handleInput("\r");
	assert.deepEqual(h.calls.preview, ["/sessions/alpha.jsonl"]);
	text = draw(component, 90);
	assert.match(text, /Sessions · Preview · Alpha 计划/);
	assert.match(text, /User/);
	assert.match(text, /Assistant/);
	assert.match(text, /User visible α/);
	assert.match(text, /second line/);
	component.handleInput("\x1b");
	text = draw(component, 90);
	assert.match(text, /Sessions · 1/);
	assert.equal(h.calls.preview.length, 1);

	// Browsing and previewing never create or write the sidecar.
	assert.equal(existsSync(prefsFile), false);

	// Pin and favorites filter survive closing and reopening the browser through the sidecar.
	component.handleInput("\x10");
	text = draw(component, 90);
	assert.match(text, /★/);
	assert.equal(existsSync(prefsFile), true);
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { pinned: true } } });
	assert.doesNotMatch(readFileSync(prefsFile, "utf8"), /\/sessions\/|alpha first|Alpha 计划/);
	component.handleInput("\t");
	text = draw(component, 90);
	assert.match(text, /★ 1/);
	assert.match(text, /Alpha 计划/);
	component.handleInput("\x1b");
	await promise;
	assert.equal(ui.confirms.length, 0);

	const second = await start(h.command, ui);
	text = draw(second.component, 90);
	assert.match(text, /★/);
	second.component.handleInput("\t");
	text = draw(second.component, 90);
	assert.match(text, /Alpha 计划/);
	assert.doesNotMatch(text, /Old work/);
	second.component.handleInput("\t");
	text = draw(second.component, 90);
	assert.match(text, /No archived sessions\./);
	second.component.handleInput("\t");

	// A failing preview shows a local message without crashing.
	for (const char of "Broken") second.component.handleInput(char);
	text = draw(second.component, 90);
	assert.match(text, /Broken preview/);
	second.component.handleInput("\r");
	text = draw(second.component, 90);
	assert.match(text, /Preview unavailable/);
	second.component.handleInput("\x1b");
	second.component.handleInput("\x1b");
	await second.promise;
});

test("sessions switch asks confirmation; /sessions all lists other projects and confirms explicitly", async t => {
	noWorker(t, { PI_CODING_AGENT_DIR: tempAgentDir(t) });
	const current = [info({ path: "/sessions/alpha.jsonl", name: "Alpha", modified: new Date("2024-02-02T00:00:00Z") })];
	const other = info({ path: "/sessions/other.jsonl", name: "Gamma", cwd: "/other/project", firstMessage: "Gamma first", modified: new Date("2024-03-03T00:00:00Z") });
	const h = installHarness(current, [current[0], other], {});
	const ui = createUi(false);

	const first = await start(h.command, ui);
	assert.match(draw(first.component, 90), /Alpha/);
	first.component.handleInput("\x1bs");
	await first.promise;
	assert.equal(ui.switches.length, 0);
	assert.equal(ui.confirms.length, 1);
	assert.equal(ui.confirms[0].title, "Switch session?");
	assert.match(ui.confirms[0].message, /Alpha/);
	assert.match(ui.confirms[0].message, /\/sessions\/alpha\.jsonl/);
	assert.doesNotMatch(ui.confirms[0].message, /from project/);

	ui.setConfirm(true);
	const accepted = await start(h.command, ui);
	accepted.component.handleInput("\x1bs");
	await accepted.promise;
	assert.deepEqual(ui.switches, ["/sessions/alpha.jsonl"]);
	assert.equal(ui.confirms.length, 2);

	ui.setConfirm(false);
	const all = await start(h.command, ui, "all");
	assert.equal(h.calls.listAll, 1);
	assert.equal(h.calls.list.length, 2);
	let text = draw(all.component, 90);
	assert.match(text, /Sessions · All projects · 2/);
	assert.match(text, /Gamma/);
	assert.match(text, /\/other\/project/);
	all.component.handleInput("\x1bs");
	await all.promise; // selected is newest Gamma across projects
	assert.equal(ui.switches.length, 1);
	assert.equal(ui.confirms.length, 3);
	assert.match(ui.confirms[2].message, /Gamma/);
	assert.match(ui.confirms[2].message, /from project \/other\/project/);
	assert.match(ui.confirms[2].message, /\/sessions\/other\.jsonl/);

	await h.command.handler("bad", ui.ctx);
	assert.deepEqual(ui.notices.at(-1), { text: "Usage: /sessions [all] [archived]", level: "warning" });
});

test("sessions skips workers, validates arguments and warns outside the TUI", async t => {
	noWorker(t, { PI_CODING_AGENT_DIR: tempAgentDir(t) });
	const commands: string[] = [];
	const pi = {
		registerCommand(name: string) { commands.push(name); },
		registerTool() {},
	} as unknown as ExtensionAPI;
	registerSessions(pi, { list: async () => [], listAll: async () => [], preview: () => [] });
	assert.deepEqual(commands, ["sessions"]);

	const ui = createUi();
	const h = installHarness([], [], {});
	await h.command.handler("weird", ui.ctx);
	assert.deepEqual(ui.notices.at(-1), { text: "Usage: /sessions [all] [archived]", level: "warning" });
	assert.equal(h.calls.list.length, 0);

	const rpc = createUi();
	(rpc.ctx as { mode: string }).mode = "rpc";
	await h.command.handler("", rpc.ctx);
	assert.deepEqual(rpc.notices.at(-1), { text: "/sessions requires interactive Pi.", level: "warning" });

	const oldRole = process.env.PI_AGENT_ROLE;
	process.env.PI_AGENT_ROLE = "worker";
	t.after(() => { if (oldRole === undefined) delete process.env.PI_AGENT_ROLE; else process.env.PI_AGENT_ROLE = oldRole; });
	const workerCommands: string[] = [];
	registerSessions({ registerCommand(name: string) { workerCommands.push(name); } } as unknown as ExtensionAPI, {
		list: async () => [], listAll: async () => [], preview: () => [],
	});
	assert.deepEqual(workerCommands, []);
});

test("sessions persist reversible archive, pin and rename/clear in a private id-only sidecar", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const prefsFile = join(agentDir, "history-sessions.json");
	const current = [
		info({ path: "/sessions/alpha.jsonl", firstMessage: "Alpha first", modified: new Date("2024-03-03T00:00:00Z") }),
		info({ path: "/sessions/beta.jsonl", firstMessage: "Beta first", modified: new Date("2024-02-02T00:00:00Z") }),
	];
	const h = installHarness(current, current, {});
	const ui = createUi();

	const first = await start(h.command, ui);
	assert.equal(existsSync(prefsFile), false);
	first.component.handleInput("\x01"); // archive selected alpha
	let text = draw(first.component, 90);
	assert.doesNotMatch(text, /Alpha first/);
	assert.match(text, /Beta first/);
	assert.equal(existsSync(prefsFile), true);
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { archived: true } } });
	assert.doesNotMatch(readFileSync(prefsFile, "utf8"), /\/sessions\/|Alpha first|Beta first/);
	first.component.handleInput("\x1b");
	await first.promise;

	const hidden = await start(h.command, ui);
	text = draw(hidden.component, 90);
	assert.equal(text.includes("Alpha first"), false);
	assert.match(text, /Sessions · 1/);
	hidden.component.handleInput("\x1b");
	await hidden.promise;

	const archived = await start(h.command, ui, "archived");
	text = draw(archived.component, 90);
	assert.match(text, /Sessions · 1/);
	assert.match(text, /Alpha first/);
	assert.match(text, /archived/);
	archived.component.handleInput("\x01"); // unarchive -> reversible
	text = draw(archived.component, 90);
	assert.match(text, /No archived sessions\./);
	archived.component.handleInput("\x1b");
	await archived.promise;
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: {} });

	const third = await start(h.command, ui);
	text = draw(third.component, 90);
	assert.match(text, /Alpha first/);
	third.component.handleInput("\x10"); // persistent pin
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { pinned: true } } });
	ui.setInput("  My Alpha  ");
	third.component.handleInput("\x12"); // rename closes the list and asks for a name
	await third.promise;
	assert.match(ui.notices.at(-1)?.text ?? "", /Session renamed to "My Alpha"\./);
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { pinned: true, name: "My Alpha" } } });

	const fourth = await start(h.command, ui);
	text = draw(fourth.component, 90);
	assert.match(text, /My Alpha/);
	assert.equal(text.includes("Alpha first"), false);
	ui.setInput("x".repeat(81));
	fourth.component.handleInput("\x12");
	await fourth.promise;
	assert.equal(ui.notices.at(-1)?.level, "warning");
	assert.match(ui.notices.at(-1)?.text ?? "", /1–80 printable characters/);
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { pinned: true, name: "My Alpha" } } });

	const fifth = await start(h.command, ui);
	ui.setInput("");
	fifth.component.handleInput("\x12"); // empty name clears the alias
	await fifth.promise;
	assert.match(ui.notices.at(-1)?.text ?? "", /Session name cleared\./);
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { version: 1, sessions: { alpha: { pinned: true } } });

	const sixth = await start(h.command, ui);
	text = draw(sixth.component, 90);
	assert.match(text, /Alpha first/);
	assert.match(text, /★ 1/);
	ui.setConfirm(true);
	sixth.component.handleInput("\x1bs");
	await sixth.promise;
	assert.equal(ui.confirms.length, 1);
	assert.match(ui.confirms[0].message, /Alpha first/);
});

test("sessions default scope is exact cwd; archived view works alone and with all projects", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const active = info({ path: "/sessions/active.jsonl", id: "active", cwd: "/work/project",
		firstMessage: "Active here", modified: new Date("2024-03-03T00:00:00Z") });
	const nested = info({ path: "/sessions/nested.jsonl", id: "nested", cwd: "/work/project/sub", firstMessage: "Nested here" });
	const other = info({ path: "/sessions/other.jsonl", id: "other", cwd: "/work/project-two", firstMessage: "Other here" });
	const archivedOther = info({ path: "/sessions/arch.jsonl", id: "arch", cwd: "/work/project-two", firstMessage: "Archived other" });
	saveSessionPrefs({ arch: { archived: true } });
	const all = [active, nested, other, archivedOther];
	const h = installHarness(all, all, {});
	const ui = createUi();

	const def = await start(h.command, ui);
	let text = draw(def.component, 90);
	assert.match(text, /Sessions · 1/);
	assert.match(text, /Active here/);
	assert.doesNotMatch(text, /Nested here|Other here|Archived other/);
	assert.equal(h.calls.list.at(-1)?.cwd, "/work/project");
	def.component.handleInput("\x1b");
	await def.promise;

	const allProjects = await start(h.command, ui, "all");
	text = draw(allProjects.component, 90);
	assert.match(text, /Sessions · All projects · 3/);
	assert.match(text, /Nested here/);
	assert.match(text, /Other here/);
	assert.doesNotMatch(text, /Archived other/);
	allProjects.component.handleInput("\x1b");
	await allProjects.promise;

	assert.equal(h.command.getArgumentCompletions?.("archived"), null, "Enter must run the full command, not complete it again");
	const archivedHere = await start(h.command, ui, "archived");
	text = draw(archivedHere.component, 90);
	assert.match(text, /No archived sessions\./);
	archivedHere.component.handleInput("\x1b");
	await archivedHere.promise;

	const archivedAll = await start(h.command, ui, "archived all");
	text = draw(archivedAll.component, 90);
	assert.match(text, /Sessions · All projects · 1/);
	assert.match(text, /Archived other/);
	assert.doesNotMatch(text, /Active here|Nested here|Other here/);
	archivedAll.component.handleInput("\x1b");
	await archivedAll.promise;
});

test("sessions fails closed when project, session, events or cancellation change during listing", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const here = info({ path: "/sessions/here.jsonl", id: "here", cwd: "/work/project",
		firstMessage: "Here session", modified: new Date("2024-03-03T00:00:00Z") });
	const other = info({ path: "/sessions/else.jsonl", id: "else", cwd: "/other/project",
		firstMessage: "Elsewhere session", modified: new Date("2024-04-04T00:00:00Z") });
	for (const scenario of ["cwd", "session", "tree", "shutdown", "abort"] as const) {
		const ui = createUi();
		const controller = scenario === "abort" ? new AbortController() : undefined;
		if (controller) ui.setSignal(controller.signal);
		let h!: ReturnType<typeof installHarness>;
		h = installHarness([here, other], [here, other], {}, new Set(), () => {
			if (scenario === "cwd") ui.setCwd("/other/project");
			else if (scenario === "session") ui.setSessionId("session-2");
			else if (scenario === "tree") h.emit("session_tree");
			else if (scenario === "shutdown") h.emit("session_shutdown");
			else controller?.abort();
		});
		const promise = Promise.resolve(h.command.handler("", ui.ctx));
		await flush();
		assert.equal(ui.opened(), undefined, scenario);
		await promise;
		assert.deepEqual(h.calls.list, [{ cwd: "/work/project", dir: "/sessions/current" }], scenario);
		assert.equal(ui.opened(), undefined, scenario);
		assert.deepEqual(ui.notices, [], scenario);
		assert.equal(ui.confirms.length, 0, scenario);
		assert.equal(ui.switches.length, 0, scenario);
		assert.equal(h.calls.preview.length, 0, scenario);
	}
});

test("sessions rechecks liveness after rename and confirmation and closes on session events", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const prefsFile = join(agentDir, "history-sessions.json");
	const alpha = info({ path: "/sessions/alpha.jsonl", id: "alpha", firstMessage: "Alpha first",
		modified: new Date("2024-03-03T00:00:00Z") });

	const h = installHarness([alpha], [alpha], {});
	const confirmed = createUi();
	const openedConfirm = await start(h.command, confirmed);
	confirmed.ui.confirm = async () => { confirmed.setSessionId("session-2"); return true; };
	openedConfirm.component.handleInput("\x1bs");
	await openedConfirm.promise;
	assert.equal(confirmed.confirms.length, 0);
	assert.equal(confirmed.switches.length, 0);
	assert.deepEqual(confirmed.notices, []);

	const renamed = createUi();
	const openedRename = await start(h.command, renamed);
	renamed.setInput("New name");
	renamed.ui.input = async () => { renamed.setCwd("/other/project"); return "New name"; };
	openedRename.component.handleInput("\x12");
	await openedRename.promise;
	assert.equal(existsSync(prefsFile), false);
	assert.deepEqual(renamed.notices, []);

	const closed = createUi();
	const opened = await start(h.command, closed);
	h.emit("session_tree");
	await opened.promise;
	assert.equal(closed.switches.length, 0);
	assert.equal(closed.confirms.length, 0);
	assert.deepEqual(closed.notices, []);
});

test("sessions reloads and merges unrelated preference changes before saving", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const prefsFile = join(agentDir, "history-sessions.json");
	const alpha = info({ path: "/sessions/alpha.jsonl", id: "alpha", firstMessage: "Alpha first",
		modified: new Date("2024-03-03T00:00:00Z") });
	const beta = info({ path: "/sessions/beta.jsonl", id: "beta", firstMessage: "Beta first",
		modified: new Date("2024-02-02T00:00:00Z") });
	const h = installHarness([alpha, beta], [alpha, beta], {});
	const ui = createUi();
	const opened = await start(h.command, ui);
	saveSessionPrefs({ beta: { pinned: true } });
	opened.component.handleInput("\x10");
	assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), {
		version: 1, sessions: { alpha: { pinned: true }, beta: { pinned: true } },
	});
	opened.component.handleInput("\x1b");
	await opened.promise;
});

test("unreadable session sidecar keeps browsing available and is never overwritten", async t => {
	const agentDir = tempAgentDir(t);
	noWorker(t, { PI_CODING_AGENT_DIR: agentDir });
	const prefsFile = join(agentDir, "history-sessions.json");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(prefsFile, "{broken");
	const current = [info({ path: "/sessions/alpha.jsonl", firstMessage: "Alpha first" })];
	const h = installHarness(current, current, {});
	const ui = createUi();
	const opened = await start(h.command, ui);
	assert.equal(ui.notices[0]?.level, "warning");
	assert.match(ui.notices[0]?.text ?? "", /Session preferences are unreadable/);
	assert.match(draw(opened.component, 90), /Alpha first/);
	opened.component.handleInput("\x10");
	assert.equal(ui.notices.at(-1)?.level, "warning");
	assert.match(ui.notices.at(-1)?.text ?? "", /no changes were saved/);
	assert.equal(readFileSync(prefsFile, "utf8"), "{broken");
	opened.component.handleInput("\x1b");
	await opened.promise;
});
