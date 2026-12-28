import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
	SessionManager, type AgentSession, type ExtensionAPI, type ExtensionCommandContext, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { directories, destination } from "../src/paths.ts";
import { inspect, prepare, previousDirectory } from "../src/transfer.ts";

function setup(t: TestContext, shared = false) {
	const home = mkdtempSync(join(tmpdir(), "pi-cwd-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const from = join(home, "one");
	const to = join(home, "二 project");
	for (const dir of [agentDir, from, to]) mkdirSync(dir);
	t.mock.property(process, "env", { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" });
	const storage = shared ? join(home, "custom") : undefined;
	const sm = SessionManager.create(from, storage);
	return { agentDir, home, from, to, sm, storage };
}

function addHistory(sm: SessionManager) {
	sm.appendMessage({ role: "user", timestamp: 1, content: "old history" });
	const tail = sm.appendMessage({ role: "user", timestamp: 2, content: "recent" });
	const checkpoint = { nativeCompact: { version: 1, provider: "openai-codex", model: "gpt-demo",
		item: { type: "compaction", encrypted_content: "test-only" } } };
	sm.appendCompaction("Native Codex checkpoint · fixture", tail, 2000, checkpoint, true);
	sm.appendSessionInfo("Example session");
	const active = sm.appendCustomEntry("fixture", { key: 42 });
	sm.appendMessage({ role: "user", timestamp: 3, content: "other branch" });
	sm.branch(active);
	return active;
}

test("move keeps the ID, metadata, full tree and selected /tree branch; resume and /cd - resolve correctly", async t => {
	const { from, to, sm } = setup(t);
	const active = addHistory(sm);
	const old = sm.getSessionFile()!;
	const bytes = readFileSync(old);
	const original = SessionManager.open(old);
	const copy = await prepare(inspect(sm), to, "move");
	assert.deepEqual(readFileSync(old), bytes);
	const next = SessionManager.open(copy.path);
	assert.equal(next.getCwd(), to);
	assert.equal(next.getSessionId(), sm.getSessionId());
	assert.deepEqual(next.getHeader(), { ...original.getHeader(), cwd: to });
	assert.equal(next.getSessionName(), "Example session");
	assert.deepEqual(next.getEntries().slice(0, -1), original.getEntries());
	assert.equal(next.getLeafEntry()?.parentId, active);
	assert.deepEqual(next.buildSessionProjection().messages, sm.buildSessionProjection().messages);
	assert.equal(previousDirectory(next), from);
	assert.equal(statSync(copy.path).mode & 0o777, 0o600);
	copy.archive();
	assert.equal(existsSync(old), false);
	assert.deepEqual(readFileSync(old + ".moved"), bytes);
	assert.equal(SessionManager.findById(from, copy.id), undefined);
	assert.equal(SessionManager.findById(to, copy.id), copy.path);
	const back = await prepare(inspect(next), from, "move");
	back.archive();
	assert.equal(SessionManager.open(back.path).getSessionId(), copy.id);
	assert.equal(SessionManager.findById(to, copy.id), undefined);
});

test("fork keeps original intact, records parent, and honors a custom session directory", async t => {
	const { to, sm, storage } = setup(t, true);
	addHistory(sm);
	const source = inspect(sm);
	const before = readFileSync(source.file);
	const copy = await prepare(source, to, "fork");
	copy.archive();
	const next = SessionManager.open(copy.path, storage);
	assert.notEqual(copy.id, sm.getSessionId());
	assert.equal(next.getHeader()?.parentSession, source.file);
	assert.equal(next.getSessionDir(), storage);
	assert.equal(SessionManager.findById(to, copy.id, storage), copy.path);
	assert.deepEqual(readFileSync(source.file), before);
	assert.deepEqual(next.buildSessionProjection().messages, sm.buildSessionProjection().messages);
});

test("a new, unflushed Pi session can move; a --no-session run never persists", async t => {
	const { sm, from, to } = setup(t);
	assert.ok(!existsSync(sm.getSessionFile()!));
	const copy = await prepare(inspect(sm), to, "move");
	copy.archive();
	assert.equal(SessionManager.open(copy.path).getCwd(), to);
	assert.throws(() => inspect(SessionManager.inMemory(from)), /--no-session/);
});

test("conflicting IDs and changes during switch cannot overwrite another session", async t => {
	const { sm, to } = setup(t);
	addHistory(sm);
	const source = inspect(sm);
	const copy = await prepare(source, to, "move");
	await assert.rejects(prepare(source, to, "move"), /already exists/);
	sm.appendCustomEntry("shutdown", { important: true });
	assert.throws(copy.archive, /changed/);
	assert.ok(existsSync(source.file));
	const next = SessionManager.open(copy.path);
	next.appendCustomEntry("extra", {});
	copy.discard();
	assert.ok(existsSync(copy.path), "never remove a changed destination");
});

test("another process appended before /cd: do not archive an incomplete snapshot", async t => {
	const { sm, to } = setup(t);
	addHistory(sm);
	const file = sm.getSessionFile()!;
	appendFileSync(file, JSON.stringify({ type: "custom", id: "external", parentId: sm.getLeafId() }) + "\n");
	const before = readFileSync(file);
	await assert.rejects(prepare(inspect(sm), to, "move"), /on-disk session/);
	assert.deepEqual(readFileSync(file), before);
	assert.deepEqual(readdirSync(SessionManager.create(to).getSessionDir()), []);
});

test("after Continue in a new directory, moving to . repairs the missing stored cwd", async t => {
	const { sm, from, to } = setup(t);
	addHistory(sm);
	rmSync(from, { recursive: true });
	const continued = SessionManager.open(sm.getSessionFile()!, undefined, to);
	assert.equal(continued.getCwd(), to);
	assert.equal(continued.getHeader()?.cwd, from);
	const copy = await prepare(inspect(continued), to, "move");
	copy.archive();
	assert.equal(SessionManager.open(copy.path).getHeader()?.cwd, to);
	assert.equal(SessionManager.findById(to, sm.getSessionId()), copy.path);
});

test("an explicitly opened file outside Pi storage can only be forked", async t => {
	const { sm, home, to } = setup(t);
	addHistory(sm);
	const file = join(home, "shared.jsonl");
	writeFileSync(file, readFileSync(sm.getSessionFile()!));
	const source = inspect(SessionManager.open(file));
	assert.equal(source.canMove, false);
	await assert.rejects(prepare(source, to, "move"), /Pi-managed/);
	const fork = await prepare(source, to, "fork");
	fork.archive();
	assert.ok(existsSync(file));
	assert.notEqual(sm.getSessionId(), fork.id);
});

test("paths are relative to the session, not process.cwd; completions only offer directories", async t => {
	const { home, from, to } = setup(t);
	writeFileSync(join(home, "二 file"), "");
	assert.equal(await destination(from, '"../二 project"'), to);
	assert.equal(await destination(from, "~/"), homedir());
	assert.equal(await destination(from, "../二\\ project"), to);
	assert.equal(await destination(from, "-", to), to);
	await assert.rejects(destination(from, "-"), /previous/);
	await assert.rejects(destination(from, "../二 file"), /Not a directory/);
	assert.deepEqual(await directories(from, "../二"), [{ label: "二 project/", value: "../二 project/" }]);
});

test("actual Pi runtime rebinds cwd, project instructions, tools and command context", async t => {
	const { sm, agentDir, from, to } = setup(t);
	addHistory(sm);
	writeFileSync(join(from, "AGENTS.md"), "SOURCE_CONTEXT_FIXTURE");
	writeFileSync(join(to, "AGENTS.md"), "TARGET_CONTEXT_FIXTURE");
	const errors: string[] = [];
	const ui = {
		select: async (_title: string, choices: string[]) => choices.find(s => s.startsWith("Move")),
		notify: (text: string, level: string) => { if (level !== "info") errors.push(text); },
	} as unknown as ExtensionUIContext;
	const runtime = await createAgentSessionRuntime(async opts => {
		const services = await createAgentSessionServices({
			cwd: opts.cwd, agentDir, resourceLoaderOptions: {
				extensionFactories: [extension], noSkills: true, noThemes: true, noPromptTemplates: true,
			},
		});
		const result = await createAgentSessionFromServices({ ...opts, services });
		return { ...result, services, diagnostics: services.diagnostics };
	}, { cwd: from, agentDir, sessionManager: sm });
	t.after(() => runtime.dispose());
	const bind = async (session: AgentSession) => {
		await session.bindExtensions({
			mode: "tui", uiContext: ui,
			commandContextActions: {
				switchSession: (path, opts) => runtime.switchSession(path, opts),
				newSession: opts => runtime.newSession(opts), fork: (id, opts) => runtime.fork(id, opts),
				waitForIdle: async () => {}, reload: async () => {}, navigateTree: async () => ({ cancelled: true }),
			},
		});
	};
	runtime.setRebindSession(bind);
	await bind(runtime.session);
	const old = runtime.session.extensionRunner;
	assert.match(runtime.session.systemPrompt, /SOURCE_CONTEXT_FIXTURE/);
	await old.getCommand("cd")!.handler("../二 project", old.createCommandContext());
	assert.deepEqual(errors, []);
	assert.equal(runtime.cwd, to);
	assert.match(runtime.session.systemPrompt, /TARGET_CONTEXT_FIXTURE/);
	assert.doesNotMatch(runtime.session.systemPrompt, /SOURCE_CONTEXT_FIXTURE/);
	assert.equal((await runtime.session.executeBash("pwd", undefined, { excludeFromContext: true })).output.trim(), to);
	const fresh = runtime.session.extensionRunner;
	await fresh.getCommand("cd")!.handler("-", fresh.createCommandContext());
	assert.equal(runtime.cwd, from);
	assert.deepEqual(errors, []);
});

test("a vetoed switch or a busy session leaves no new JSONL files", async t => {
	const { sm, from, to } = setup(t);
	addHistory(sm);
	const notes: string[] = [];
	let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	const pi: Pick<ExtensionAPI, "on" | "registerCommand"> = {
		on: () => () => {}, registerCommand(_name, cmd) { run = cmd.handler; },
	};
	extension(pi as ExtensionAPI);
	let idle = true, count = 0;
	const ctx = {
		cwd: from, mode: "tui", hasUI: true, sessionManager: sm, isIdle: () => idle, hasPendingMessages: () => false,
		ui: { select: (_: string, choices: string[]) => choices[0], notify: (message: string) => notes.push(message) },
		switchSession: async () => { count++; return { cancelled: true }; },
	} as unknown as ExtensionCommandContext;
	await run(to, ctx);
	assert.equal(count, 1);
	assert.ok(existsSync(sm.getSessionFile()!));
	assert.deepEqual(readdirSync(SessionManager.create(to).getSessionDir()), []);
	idle = false;
	await run(to, ctx);
	assert.equal(count, 1);
	assert.match(notes.at(-1)!, /Wait for/);
});
