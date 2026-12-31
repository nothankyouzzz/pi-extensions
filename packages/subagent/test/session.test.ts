import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionForker } from "@nothankyouzzz/pi-workers/extension";
import { active, lead, setup, task } from "./fake.ts";

const invoke = "invoke_subagent";
const saved = { ...task, type_name: lead.name, session: "astra" };
const model = { provider: "local", id: "astra", reasoning: true };

async function fixture(t: TestContext) {
	const agent = await mkdtemp(join(tmpdir(), "pi-subagent-test-"));
	t.after(() => rm(agent, { recursive: true, force: true }));
	const cwd = join(agent, "project with spaces");
	const store = join(agent, "sessions", "--project--");
	const file = join(store, "2026-01-01_astra-123.jsonl");
	await mkdir(cwd);
	await mkdir(store, { recursive: true });
	const original = [
		{ type: "session", id: "astra-123", version: 3, cwd },
		{ type: "thinking_level_change", id: "a", parentId: null, thinkingLevel: "high" },
		{ type: "model_change", id: "old", parentId: "a", provider: "local", modelId: "router" },
		{ type: "message", id: "b", parentId: "old", message: { role: "user", content: "private text" } },
		{ type: "thinking_level_change", id: "c", parentId: "b", thinkingLevel: "minimal" },
		{ type: "model_change", id: "d", parentId: "c", provider: "unavailable", modelId: "other" },
		{ type: "message", id: "e", parentId: "b", message: { role: "assistant", provider: "local", model: "astra" } },
	].map(row => JSON.stringify(row) + "\n").join("");
	await writeFile(file, original);
	const grants = new Set(active);
	const ctx = {
		cwd: agent, hasUI: true, isProjectTrusted: () => true, scopedModels: [] as unknown[],
		model: { ...model, id: "caller" }, thinkingLevel: "minimal",
		ui: { confirm: async (_title: string, _message: string, _options: { signal: AbortSignal }) => true },
		sessionManager: { getSessionDir: () => join(agent, "custom"), getSessionId: () => "caller" },
		modelRegistry: { getAvailable: () => [model], find: (_provider: string, _id: string) => ({ api: "fixture" }) },
	};
	const { team, pool } = setup({
		root: () => ({ cwd: agent, tools: grants, workspace: () => assert.fail("worker defaults used"), select: () => assert.fail("default model used") }),
		session: sessionForker(ctx as unknown as ExtensionContext, agent, () => grants),
	});
	t.after(() => team.close());
	return { agent, cwd, store, file, original, grants, ctx, team, pool };
}

test("ID, prefix and path fork a private snapshot with branch settings and normal profile limits", async t => {
	const { cwd, ctx, team, pool, original, file, agent } = await fixture(t);
	const start = pool.start.bind(pool);
	pool.start = async options => {
		assert.equal(options.fork, undefined);
		const copy = options.privateSession!;
		assert.notEqual(copy.path, file);
		const [head, ...rows] = (await readFile(copy.path, "utf8")).split("\n");
		assert.equal(JSON.parse(head).id, copy.id);
		assert.equal(rows.join("\n"), original.slice(original.indexOf("\n") + 1));
		assert.equal((await stat(copy.path)).mode & 0o777, 0o600);
		assert.equal(options.sessionDir, join(agent, "worker-sessions"));
		assert.equal(options.cwd, cwd);
		assert.equal(options.model, "local/astra");
		assert.equal(options.thinking, "high");
		assert.equal(options.mcp, false);
		assert.ok(options.tools.includes("read") && !options.tools.includes("bash"));
		assert.ok(options.system.includes(lead.system_prompt));
		await start(options);
	};
	ctx.ui.confirm = async (_, message) => {
		for (const part of [file, cwd, "local/astra", "high", "read"]) assert.ok(message.includes(part));
		assert.doesNotMatch(message, /private text|bash/);
		return true;
	};
	for (const session of ["astra", "astra-123", file]) {
		const result = await team.request(invoke, { ...saved, session });
		assert.match(JSON.stringify(result), /"forked_from":"astra-123"/);
		assert.doesNotMatch(JSON.stringify(result), /private text/);
		const worker = pool.starts.at(-1)!;
		assert.ok((await stat(worker.privateSession!.path)).isFile());
		await assert.rejects(pool.request(worker.id, invoke, saved), /top-level/);
	}
	assert.equal(await readFile(file, "utf8"), original);
});

test("model and thinking overrides are independent, scoped, confirmed and preserve profile and cwd", async t => {
	const { team, pool, ctx, original, file, cwd } = await fixture(t);
	const other = { provider: "other", id: "new", reasoning: true };
	const dialogs: string[] = [];
	ctx.ui.confirm = async (_, message) => { dialogs.push(message); return true; };
	ctx.modelRegistry.getAvailable = () => [model, other, ctx.model];
	await team.request(invoke, { ...saved, thinking: "medium" });
	await team.request(invoke, { ...saved, model: "inherit" });
	await team.request(invoke, { ...saved, model: "other/new", thinking: "low" });
	assert.deepEqual(pool.starts.map(m => [m.model, m.thinking]), [["local/astra", "medium"], ["local/caller", "high"], ["other/new", "low"]]);
	assert.ok(pool.starts.every(m => m.cwd === cwd && m.confirmedFork && !m.tools.includes("bash") && m.system.includes(lead.system_prompt)));
	assert.match(dialogs[2], /local\/astra → other\/new · thinking: high → low/);
	assert.match(dialogs[2], /encrypted reasoning/i);
	await assert.rejects(team.request(invoke, { ...task, thinking: "low" }), /require a saved session/);
	await assert.rejects(team.request(invoke, { ...saved, thinking: "invalid" }), /Invalid/);
	await assert.rejects(team.request(invoke, { ...saved, model: "missing/no" }), /not available/);
	ctx.scopedModels = [{ model: other, thinkingLevel: "low" }];
	await assert.rejects(team.request(invoke, { ...saved, model: "other/new" }), /thinking/);
	await assert.rejects(team.request(invoke, { ...saved, model: "other/new", thinking: "max" }), /thinking/);
	assert.equal(dialogs.length, 3);
	await team.request(invoke, { ...saved, model: "other/new", thinking: "low" });
	assert.equal(pool.starts.length, 4);
	assert.equal(await readFile(file, "utf8"), original);
});

test("the last response supersedes a stale model entry, but not a virtual selection or a later change", async t => {
	const { team, pool, ctx, file } = await fixture(t);
	await team.request(invoke, saved);
	assert.equal(pool.starts[0].model, "local/astra");
	ctx.modelRegistry.find = () => ({ api: "pi-virtual" });
	ctx.modelRegistry.getAvailable = () => [model, { ...model, id: "router" }];
	await team.request(invoke, saved);
	assert.equal(pool.starts[1].model, "local/router");
	await appendFile(file, JSON.stringify({ type: "model_change", id: "tail", parentId: "e", provider: "local", modelId: "astra" }) + "\n");
	await team.request(invoke, saved);
	assert.equal(pool.starts[2].model, "local/astra");
});

test("rejects conflicts, ambiguous or mismatched IDs, missing scope and invalid input without starting", async t => {
	const { team, ctx, pool, file, store, original } = await fixture(t);
	for (const bad of [{ count: 2 }, { count: 1 }, { workspace: "inherit" }, { fork: true }, { context_ids: ["id"] }, { session: " " }]) {
		await assert.rejects(team.request(invoke, { ...saved, ...bad }), /one worker|Invalid/);
	}
	ctx.hasUI = false;
	await assert.rejects(team.request(invoke, saved), /confirmation/);
	ctx.hasUI = true;
	await assert.rejects(team.request(invoke, { ...saved, session: "unknown" }), /No matching/);
	await writeFile(join(store, "time_astra-2.jsonl"), original);
	await assert.rejects(team.request(invoke, saved), /Ambiguous/);
	await assert.rejects(team.request(invoke, { ...saved, session: "astra-2" }), /header/);
	await symlink(file, join(store, "link.jsonl"));
	await assert.rejects(team.request(invoke, { ...saved, session: join(store, "link.jsonl") }));
	const byPath = { ...saved, session: file };
	ctx.scopedModels = [{ model: { ...model, id: "other" } }];
	await assert.rejects(team.request(invoke, byPath), /scope/);
	ctx.scopedModels = [{ model, thinkingLevel: "low" }];
	await assert.rejects(team.request(invoke, byPath), /thinking/);
	ctx.scopedModels = [];
	await writeFile(file, original.replace("astra-123", "caller"));
	await assert.rejects(team.request(invoke, byPath), /caller/);
	await writeFile(file, original.replace('"parentId":"b"', '"parentId":"c"'));
	await assert.rejects(team.request(invoke, byPath), /tree/);
	await writeFile(file, original + "{private-truncated");
	await assert.rejects(team.request(invoke, byPath), /^Error: Invalid or incomplete session JSONL\.$/);
	assert.deepEqual(pool.starts, []);
	assert.deepEqual(team.rows(), []);
});

test("consent, file identity, permissions and cleanup are checked across awaits", async t => {
	const { team, ctx, grants, pool, file, original, agent } = await fixture(t);
	ctx.ui.confirm = async () => false;
	await assert.rejects(team.request(invoke, saved), /declined/);
	ctx.ui.confirm = async () => { await appendFile(file, "\n"); return true; };
	await assert.rejects(team.request(invoke, saved), /changed/);
	await writeFile(file, original);
	ctx.ui.confirm = async () => { grants.delete("read"); return true; };
	await assert.rejects(team.request(invoke, saved), /tools changed/);
	assert.deepEqual(pool.starts, []);
	ctx.ui.confirm = async () => true;
	pool.failStart = 1;
	await assert.rejects(team.request(invoke, saved), /Startup rejected/);
	assert.deepEqual(await readdir(join(agent, "worker-sessions")), []);
	assert.equal(await readFile(file, "utf8"), original);
	assert.deepEqual(team.rows(), []);
});

test("shutdown aborts pending consent and even a late yes cannot launch a worker", async t => {
	const { team, ctx, pool } = await fixture(t);
	let ready!: () => void;
	const entered = new Promise<void>(resolve => { ready = resolve; });
	ctx.ui.confirm = async (_, __, { signal }) => {
		ready();
		await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		return true;
	};
	const pending = assert.rejects(team.request(invoke, saved), /abort/i);
	await entered;
	await assert.rejects(team.request(invoke, saved), /pending/);
	await team.close();
	await pending;
	assert.deepEqual(pool.starts, []);
});
