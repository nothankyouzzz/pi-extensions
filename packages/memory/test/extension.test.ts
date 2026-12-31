import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	SessionManager, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, type Component } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import memory from "../src/index.ts";
import { projectKey } from "../src/store.ts";

function tempDir(t: TestContext, prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setupAgent(t: TestContext) {
	const dir = tempDir(t, "pi-memory-agent-");
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir,
		PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	return dir;
}

interface Notice { text: string; level: string; }

function createHost(t: TestContext, agentDir: string, options: { cwd?: string } = {}) {
	const cwd = options.cwd ?? tempDir(t, "pi-memory-project-");
	const session = SessionManager.inMemory(cwd);
	const seed = session.appendMessage({ role: "user", content: "seed", timestamp: 1 });
	const handlers = new Map<string, { handler: (event: unknown, ctx: unknown) => unknown }>();
	const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
	const tools = new Map<string, ToolDefinition>();
	const notices: Notice[] = [];
	const errors: string[] = [];
	const state = {
		confirmQueue: [] as boolean[], editorQueue: [] as (string | undefined)[],
		confirmCalls: [] as { title: string; message: string }[],
		editorCalls: [] as { title: string; prefill?: string }[],
		component: undefined as (Component & { close(): void }) | undefined,
		customOptions: undefined as unknown,
		closed: 0, redraws: 0, sends: 0, appends: 0,
	};
	let editor = "";
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const ctx = {
		mode: "tui", hasUI: true, cwd, sessionManager: session,
		ui: {
			notify(text: string, level: "info" | "warning" | "error" = "info") { notices.push({ text, level }); },
			confirm(title: string, message: string) {
				state.confirmCalls.push({ title, message });
				return Promise.resolve(state.confirmQueue.length ? state.confirmQueue.shift()! : false);
			},
			editor(title: string, prefill?: string) {
				state.editorCalls.push({ title, prefill });
				return Promise.resolve(state.editorQueue.length ? state.editorQueue.shift() : prefill);
			},
			custom(factory: (...args: unknown[]) => Component, customOptions: unknown) {
				state.customOptions = customOptions;
				return new Promise(resolve => {
					const tui = { terminal: { rows: 22 }, requestRender() { state.redraws++; } };
					const component = factory(tui, theme, keys, (value: unknown) => {
						state.closed++;
						resolve(value);
					});
					state.component = component as Component & { close(): void };
				});
			},
			getEditorText() { return editor; },
			setEditorText(value: string) { editor = value; },
		},
	} as unknown as ExtensionCommandContext & { mode: string; hasUI: boolean; sessionManager: SessionManager; cwd: string };
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, { handler }); },
		registerCommand(name: string, spec: Omit<RegisteredCommand, "name" | "sourceInfo">) { commands.set(name, spec); },
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		appendEntry() { state.appends++; throw new Error("must not append session entries"); },
		sendMessage() { state.sends++; throw new Error("must not send messages"); },
		sendUserMessage() { state.sends++; throw new Error("must not send messages"); },
	} as unknown as ExtensionAPI;
	memory(pi);

	const run = (args = "") => {
		const command = commands.get("memory");
		assert.ok(command, "command should be registered");
		return command.handler(args, ctx);
	};
	const callTool = async (name: string, args: unknown) => {
		const tool = tools.get(name);
		assert.ok(tool, `${name} should be registered`);
		const result = await tool.execute("call-1", args as never, undefined, undefined, ctx as never);
		const part = result.content[0];
		assert.equal(part?.type, "text");
		return { json: JSON.parse(part.text), raw: part.text, isError: result.isError === true };
	};
	const open = (args = "") => {
		const pending = run(args);
		assert.ok(state.component, "browser should open synchronously");
		return { pending, component: state.component! };
	};
	const draw = (width = 96) => state.component!.render(width).map(stripTerminalSequences).join("\n");
	const key = (data: string) => state.component!.handleInput!(data);
	const switchProject = (dir: string) => {
		const next = SessionManager.inMemory(dir);
		const entry = next.appendMessage({ role: "user", content: "seed other", timestamp: 2 });
		Object.assign(ctx, { cwd: dir, sessionManager: next });
		return { session: next, seed: entry };
	};
	return {
		ctx, session, seed, agentDir, cwd, commands, tools, handlers, notices, errors, state,
		get editor() { return editor; },
		setEditor(value: string) { editor = value; },
		emit(event: string, payload: unknown = {}) { handlers.get(event)?.handler(payload, ctx); },
		run, callTool, open, draw, key, switchProject,
		path: join(agentDir, "memory.json"),
		doc() { return existsSync(join(agentDir, "memory.json")) ? JSON.parse(readFileSync(join(agentDir, "memory.json"), "utf8")) : { version: 1, notes: [], proposals: [] }; },
	};
}

test("workers register no command, tool or lifecycle handler", (t) => {
	const agent = setupAgent(t);
	process.env.PI_AGENT_ROLE = "worker";
	const host = createHost(t, agent);
	assert.equal(host.commands.size, 0);
	assert.equal(host.tools.size, 0);
	assert.equal(host.handlers.size, 0);
	assert.equal(existsSync(host.path), false);
});

test("project scope is the default, global requires deliberate selection, and sources stay local ids", async (t) => {
	const agent = setupAgent(t);
	const host = createHost(t, agent);
	const projectA = host.cwd;
	assert.deepEqual([...host.handlers.keys()].sort(), ["session_shutdown", "session_start", "session_tree"]);
	assert.deepEqual([...host.tools.keys()], ["memory_propose"]);
	assert.equal(host.commands.has("memory"), true);

	// Cancelling approval creates nothing.
	host.state.confirmQueue.push(false);
	await host.run("add Local fact");
	assert.equal(existsSync(host.path), false);
	assert.match(host.notices.at(-1)!.text, /not saved/);
	assert.equal(host.state.confirmCalls.at(-1)!.title, "Save project memory?");

	host.state.confirmQueue.push(true);
	await host.run("add Local fact");
	const afterLocal = host.doc();
	assert.equal(afterLocal.notes.length, 1);
	const local = afterLocal.notes[0];
	assert.equal(local.text, "Local fact");
	assert.equal(local.scope, "project");
	assert.equal(local.project, projectKey(projectA));
	assert.deepEqual(local.source, { sessionId: host.session.getSessionId(), entryId: host.seed });
	const raw = readFileSync(host.path, "utf8");
	assert.equal(raw.includes(projectA), false);
	assert.equal(raw.includes(agent), false);
	assert.equal(raw.includes('"path"'), false);

	const opened = host.open();
	assert.match(host.draw(), /Memory · Project · 1 note/);
	assert.match(host.draw(), /Local fact/);
	host.key("\x1b");
	await opened.pending;

	// Another project cannot see project A's note.
	const projectBDir = tempDir(t, "pi-memory-project-");
	const b = host.switchProject(projectBDir);
	const other = host.open();
	assert.match(host.draw(), /Memory · Project · empty/);
	assert.doesNotMatch(host.draw(), /Local fact/);
	host.key("\x1b");
	await other.pending;

	// Global is only saved when explicitly selected, and is visible from both projects.
	host.state.confirmQueue.push(true);
	await host.run("add --global Shared fact");
	assert.equal(host.state.confirmCalls.at(-1)!.title, "Save global memory?");
	const afterGlobal = host.doc();
	assert.equal(afterGlobal.notes.length, 2);
	const global = afterGlobal.notes.find((note: { scope: string }) => note.scope === "global");
	assert.equal(global.text, "Shared fact");
	assert.equal(global.project, undefined);
	assert.deepEqual(global.source, { sessionId: b.session.getSessionId(), entryId: b.seed });

	const globalView = host.open("--global");
	assert.match(host.draw(), /Memory · Global · 1 note/);
	assert.match(host.draw(), /Shared fact/);
	host.key("\x1b");
	await globalView.pending;
	const switchedView = host.open();
	assert.match(host.draw(), /Memory · Project · empty/);
	host.key("\t");
	assert.match(host.draw(), /Memory · Global · 1 note/);
	assert.match(host.draw(), /Shared fact/);
	host.key("\x1b");
	await switchedView.pending;

	host.switchProject(projectA);
	const back = host.open();
	assert.match(host.draw(), /Local fact/);
	assert.doesNotMatch(host.draw(), /Shared fact/);
	host.key("\t");
	assert.match(host.draw(), /Shared fact/);
	host.key("\x1b");
	await back.pending;
});

test("a concurrent change cannot be approved from a stale review, and RPC cannot replace a draft", async t => {
	const host = createHost(t, setupAgent(t));
	assert.equal(host.tools.get("memory_propose")?.defaultActive, false);
	await host.callTool("memory_propose", { text: "original" });
	const review = host.open();
	const doc = host.doc();
	doc.proposals[0].text = "different proposal";
	writeFileSync(host.path, JSON.stringify(doc));
	host.key("a");
	await review.pending;
	assert.deepEqual(host.doc(), doc);
	assert.match(host.notices.at(-1)!.text, /changed during review/);
	host.state.confirmQueue.push(true);
	await host.run("add Local note");
	const saved = host.doc();
	Object.assign(host.ctx, { mode: "rpc", hasUI: true });
	host.setEditor("original draft");
	await host.run("use " + saved.notes[0].id);
	await host.run("delete " + saved.notes[0].id);
	assert.equal(host.editor, "original draft");
	assert.deepEqual(host.doc(), saved);
	assert.equal(host.state.sends, 0);
});

test("agent proposals stay pending, never expose notes or paths, and preserve source through review", async (t) => {
	const agent = setupAgent(t);
	const host = createHost(t, agent);
	host.state.confirmQueue.push(true);
	await host.run("add Existing secret-token note");
	const existing = host.doc().notes[0];
	const before = host.doc();
	const sourceAtProposal = { sessionId: host.session.getSessionId(), entryId: host.session.getLeafId() ?? null };

	const proposed = await host.callTool("memory_propose", { text: "Prefer tabs over spaces" });
	assert.equal(proposed.isError, false);
	assert.equal(proposed.json.status, "queued");
	assert.equal(proposed.json.scope, "project");
	assert.ok(proposed.json.id);
	for (const secret of ["secret-token", "Existing secret-token note", host.cwd, agent, host.path]) {
		assert.equal(proposed.raw.includes(secret), false, `tool result must not contain ${secret}`);
	}
	const queued = host.doc();
	assert.deepEqual(queued.notes, before.notes);
	assert.equal(queued.proposals.length, 1);
	const proposal = queued.proposals[0];
	assert.equal(proposal.text, "Prefer tabs over spaces");
	assert.deepEqual(proposal.source, sourceAtProposal);
	assert.equal(proposal.project, projectKey(host.cwd));
	assert.equal(queued.notes.some((note: { id: string }) => note.id === proposal.id), false);

	// Review panel defaults to project and shows pending before approved notes.
	let review = host.open();
	assert.match(host.draw(), /Memory · Project · 1 note · 1 pending/);
	assert.match(host.draw(), /pending .*Prefer tabs over spaces/);
	assert.match(host.draw(), /Source · session/);
	assert.equal(host.state.sends, 0);
	// Move the pending proposal to global without approving it.
	host.key("s");
	await review.pending;
	const moved = host.doc();
	assert.equal(moved.proposals[0].scope, "global");
	assert.equal(moved.proposals[0].project, undefined);
	assert.deepEqual(moved.proposals[0].source, sourceAtProposal);
	assert.equal(moved.notes.length, 1);
	assert.match(host.notices.at(-1)!.text, /moved to global\. Still pending/);

	// Correct the pending proposal text; still pending and no note changes.
	review = host.open("--global");
	host.state.editorQueue.push("Prefer tabs; keep lines short");
	host.key("e");
	await review.pending;
	assert.equal(host.state.editorCalls.at(-1)!.prefill, "Prefer tabs over spaces");
	const correctedProposal = host.doc();
	assert.equal(correctedProposal.proposals[0].text, "Prefer tabs; keep lines short");
	assert.deepEqual(correctedProposal.proposals[0].source, sourceAtProposal);
	assert.equal(correctedProposal.notes.length, 1);
	assert.match(host.notices.at(-1)!.text, /still pending review/);

	// Explicit approval creates the note once with the original source preserved.
	review = host.open("--global");
	host.key("\r");
	await review.pending;
	const approvedDoc = host.doc();
	assert.equal(approvedDoc.proposals.length, 0);
	assert.equal(approvedDoc.notes.length, 2);
	const approved = approvedDoc.notes.find((note: { id: string }) => note.id === proposal.id);
	assert.equal(approved.text, "Prefer tabs; keep lines short");
	assert.equal(approved.scope, "global");
	assert.equal(approved.project, undefined);
	assert.deepEqual(approved.source, sourceAtProposal);
	assert.equal(host.state.sends, 0);
	assert.equal(host.state.appends, 0);

	// Correcting an approved note preserves its id and original source.
	host.state.confirmQueue.push(true);
	await host.run(`correct ${existing.id} Corrected existing note`);
	let note = host.doc().notes.find((item: { id: string }) => item.id === existing.id);
	assert.equal(note.text, "Corrected existing note");
	assert.equal(note.id, existing.id);
	assert.equal(note.scope, "project");
	assert.equal(note.project, existing.project);
	assert.deepEqual(note.source, existing.source);
	assert.equal(note.createdAt, existing.createdAt);
	// Cancelling a correction leaves the note unchanged.
	host.state.confirmQueue.push(false);
	await host.run(`correct ${existing.id} Discarded change`);
	note = host.doc().notes.find((item: { id: string }) => item.id === existing.id);
	assert.equal(note.text, "Corrected existing note");
	// The editor path prefills the current text.
	host.state.editorQueue.push("Corrected through editor");
	host.state.confirmQueue.push(true);
	await host.run(`correct ${existing.id}`);
	assert.equal(host.state.editorCalls.at(-1)!.prefill, "Corrected existing note");
	note = host.doc().notes.find((item: { id: string }) => item.id === existing.id);
	assert.equal(note.text, "Corrected through editor");
	assert.deepEqual(note.source, existing.source);

	// Explicit reuse appends to the existing draft without sending or replacing it.
	host.setEditor("My draft");
	review = host.open();
	host.key("\r");
	await review.pending;
	assert.equal(host.editor, "My draft\nCorrected through editor");
	assert.equal(host.state.sends, 0);
	assert.equal(host.state.appends, 0);
	assert.match(host.notices.at(-1)!.text, /Appended memory/);

	// Delete asks for confirmation and can be cancelled.
	review = host.open();
	host.state.confirmQueue.push(false);
	host.key("d");
	await review.pending;
	assert.equal(host.doc().notes.some((item: { id: string }) => item.id === existing.id), true);
	review = host.open();
	host.state.confirmQueue.push(true);
	host.key("d");
	await review.pending;
	assert.equal(host.doc().notes.some((item: { id: string }) => item.id === existing.id), false);
	assert.equal(host.state.confirmCalls.at(-1)!.title, "Delete memory?");
});

test("declining a proposal and lifecycle tree changes never save or leak unreviewed text", async (t) => {
	const agent = setupAgent(t);
	const host = createHost(t, agent);
	await host.callTool("memory_propose", { text: "Temporary proposal" });
	let review = host.open();
	host.state.confirmQueue.push(false);
	host.key("d");
	await review.pending;
	assert.equal(host.doc().proposals.length, 1);
	review = host.open();
	host.state.confirmQueue.push(true);
	host.key("d");
	await review.pending;
	assert.equal(host.doc().proposals.length, 0);
	assert.equal(host.doc().notes.length, 0);
	assert.match(host.notices.at(-1)!.text, /Discarded proposal/);

	const second = await host.callTool("memory_propose", { text: "Tree closes safely" });
	assert.equal(second.isError, false);
	const closesBefore = host.state.closed;
	const opened = host.open();
	host.emit("session_tree");
	await opened.pending;
	assert.equal(host.state.closed, closesBefore + 1);
	assert.equal(host.doc().proposals.length, 1);
	assert.equal(host.doc().notes.length, 0);
});

test("stale review actions cannot read or write after the session moves", async (t) => {
	const host = createHost(t, setupAgent(t));
	host.state.confirmQueue.push(true);
	await host.run("add Project A fact");
	const note = host.doc().notes[0];
	const other = tempDir(t, "pi-memory-project-");

	// A note reviewed in project A cannot be appended after switching projects.
	host.setEditor("draft");
	const reuse = host.open();
	host.switchProject(other);
	host.key("\r");
	await reuse.pending;
	assert.equal(host.editor, "draft");
	assert.match(host.notices.at(-1)!.text, /changed during review/);

	// A pending proposal reviewed in project A cannot be approved after switching projects.
	host.switchProject(host.cwd);
	await host.callTool("memory_propose", { text: "Pending fact" });
	const review = host.open();
	host.switchProject(other);
	host.key("a");
	await review.pending;
	assert.equal(host.doc().proposals.length, 1);
	assert.deepEqual(host.doc().notes, [note]);
	assert.match(host.notices.at(-1)!.text, /changed during review/);
});

test("session changes during memory dialogs prevent stale confirmations", async (t) => {
	const host = createHost(t, setupAgent(t));
	host.state.confirmQueue.push(true);
	await host.run("add Project A fact");
	const note = host.doc().notes[0];
	const other = tempDir(t, "pi-memory-project-");
	const originalConfirm = host.ctx.ui.confirm;
	const originalEditor = host.ctx.ui.editor;

	host.ctx.ui.confirm = async () => { host.switchProject(other); return true; };
	await host.run(`delete ${note.id}`);
	assert.deepEqual(host.doc().notes, [note]);
	assert.match(host.notices.at(-1)!.text, /changed during review/);

	host.switchProject(host.cwd);
	host.ctx.ui.editor = async () => { host.switchProject(other); return "Stale correction"; };
	host.ctx.ui.confirm = async () => true;
	await host.run(`correct ${note.id}`);
	assert.deepEqual(host.doc().notes, [note]);
	assert.match(host.notices.at(-1)!.text, /changed during review/);

	// A branch change during confirmation changes the source entry; do not save stale.
	const current = host.switchProject(host.cwd);
	host.ctx.ui.editor = originalEditor;
	host.ctx.ui.confirm = async () => {
		current.session.appendCustomEntry("fixture", { changed: true });
		return true;
	};
	await host.run("add After branch change");
	assert.deepEqual(host.doc().notes, [note]);
	assert.match(host.notices.at(-1)!.text, /changed during review/);
	host.ctx.ui.confirm = originalConfirm;
});

test("returning to the same leaf cannot revive an earlier memory confirmation", async t => {
	const host = createHost(t, setupAgent(t));
	host.state.confirmQueue.push(true);
	await host.run("add original");
	const before = host.doc();
	const id = before.notes[0].id;
	host.ctx.ui.confirm = async () => {
		host.emit("session_tree", { oldLeafId: "a", newLeafId: "b" });
		host.emit("session_tree", { oldLeafId: "b", newLeafId: "a" });
		return true;
	};
	for (const input of ["add other", `correct ${id} replaced`, `delete ${id}`]) {
		await host.run(input);
		assert.deepEqual(host.doc(), before);
	}
	const review = host.open();
	host.key("d");
	await review.pending;
	assert.deepEqual(host.doc(), before);
});

test("malformed storage rejects tool and command without exposing paths or overwriting data", async (t) => {
	const agent = setupAgent(t);
	const host = createHost(t, agent);
	const broken = "{not valid json";
	writeFileSync(host.path, broken);
	const tool = await host.callTool("memory_propose", { text: "Should not save" });
	assert.equal(tool.isError, true);
	for (const secret of [host.path, agent, "memory.json"]) assert.equal(tool.raw.includes(secret), false);
	await host.run("add Should not save");
	assert.equal(host.notices.at(-1)!.level, "error");
	assert.equal(host.notices.at(-1)!.text.includes(agent), false);
	assert.equal(readFileSync(host.path, "utf8"), broken);

	// Validation failures in the tool are also path-free and do not change storage.
	writeFileSync(host.path, JSON.stringify({ version: 1, notes: [], proposals: [] }));
	const tooLong = await host.callTool("memory_propose", { text: "x".repeat(5000) });
	assert.equal(tooLong.isError, true);
	assert.equal(tooLong.raw.includes(host.path), false);
	assert.equal(host.doc().proposals.length, 0);
});

test("non-TUI /memory is a bounded read-only report and never saves", async (t) => {
	const agent = setupAgent(t);
	const host = createHost(t, agent);
	host.state.confirmQueue.push(true);
	await host.run("add Read-only report fact");
	const before = readFileSync(host.path, "utf8");
	Object.assign(host.ctx, { mode: "print", hasUI: false });
	const written: string[] = [];
	const errors: string[] = [];
	const stdout = t.mock.method(process.stdout, "write", (text: string) => { written.push(text); return true; });
	const stderr = t.mock.method(process.stderr, "write", (text: string) => { errors.push(text); return true; });
	try {
		await host.run("");
		await host.run("add Sneaky write");
	} finally {
		stdout.mock.restore();
		stderr.mock.restore();
	}
	assert.equal(written.length, 1);
	assert.match(written[0], /Memory · Project · 1 note/);
	assert.match(written[0], /Read-only report fact/);
	assert.match(written[0], /source: session/);
	assert.match(errors.join(""), /requires interactive Pi confirmation/);
	assert.equal(readFileSync(host.path, "utf8"), before);
	assert.equal(host.state.sends, 0);
});
