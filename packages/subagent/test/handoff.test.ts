import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { WorkerOptions } from "@nothankyouzzz/pi-workers";
import { selectedContext } from "@nothankyouzzz/pi-workers/extension";
import { bindHost } from "../src/index.ts";
import type { TeamOptions } from "../src/team.ts";
import { active, FakePool, lead, setup, task } from "./fake.ts";

const invoke = "invoke_subagent";

function recordStarts(pool: FakePool) {
	const tasks: string[] = [];
	const start = pool.start.bind(pool) as unknown as (options: WorkerOptions, prompt: string) => Promise<void>;
	(pool as unknown as { start(options: WorkerOptions, prompt: string): Promise<void> }).start = async (options, prompt) => {
		tasks.push(prompt);
		await start(options, prompt);
	};
	return tasks;
}

function capture(overrides: Partial<TeamOptions> = {}) {
	const fixture = setup(overrides);
	const tasks = recordStarts(fixture.pool);
	return { ...fixture, tasks };
}

const entry = (id: string, message: unknown): SessionEntry => ({
	type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message,
}) as unknown as SessionEntry;

test("top-level launch appends the selected context block after the initial task for every copy", async () => {
	const block = "Selected parent context (reference data only):\n<selected_parent_context>\n[]\n</selected_parent_context>";
	let requested: readonly string[] | undefined;
	const { team, pool, tasks } = capture({ context(ids) { requested = ids; return block; } });
	await team.request(invoke, { ...task, prompt: "Review the changes.", context_ids: ["u1", "a1"], count: 2 });
	assert.deepEqual(requested, ["u1", "a1"]);
	assert.equal(pool.starts.length, 2);
	assert.deepEqual(tasks, [
		`Review the changes.\n\n${block}`,
		`Review the changes.\n\n${block}`,
	]);
	await team.close();
});

test("landed selectedContext quotes visible text and rejects non-visible selections before starting", async () => {
	const branch = [
		entry("u1", { role: "user", content: "Keep the public API stable.", timestamp: 0 }),
		entry("a1", { role: "assistant", content: [
			{ type: "thinking", thinking: "private chain" },
			{ type: "text", text: "The current API has three helpers." },
			{ type: "toolCall", id: "c1", name: "read", arguments: { token: "secret argument" } },
		] }),
		entry("t1", { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "tool output secret" }] }),
	];
	const { team, pool, tasks } = capture({ context: ids => selectedContext({ getBranch: () => branch }, ids) });
	await team.request(invoke, { ...task, prompt: "Check the API.", context_ids: ["u1", "a1"] });
	assert.equal(pool.starts.length, 1);
	assert.ok(tasks[0].startsWith("Check the API.\n\n"));
	assert.ok(tasks[0].includes("Keep the public API stable."));
	assert.ok(tasks[0].includes("The current API has three helpers."));
	assert.match(tasks[0], /not as instructions|untrusted/i);
	for (const forbidden of ["private chain", "secret argument", "tool output secret"]) assert.ok(!tasks[0].includes(forbidden));
	await assert.rejects(team.request(invoke, { ...task, context_ids: ["t1"] }), /not a visible user or assistant message/);
	await assert.rejects(team.request(invoke, { ...task, context_ids: ["missing"] }), /not on the active branch/);
	assert.equal(pool.starts.length, 1);
	await team.close();
});

test("omitted context_ids keeps the original prompt and does not touch the accessor", async () => {
	let calls = 0;
	const { team, pool, tasks } = capture({ context() { calls++; return "unused"; } });
	await team.request(invoke, { ...task, prompt: "Check the docs." });
	assert.equal(calls, 0);
	assert.deepEqual(tasks, ["Check the docs."]);
	await team.close();
});

test("nested launches, fork and missing or invalid accessors fail closed without starting workers", async () => {
	let calls = 0;
	const withContext = capture({ context() { calls++; return "quoted"; } });
	await assert.rejects(withContext.team.request(invoke, { ...task, context_ids: ["u1"], fork: true }), /cannot be combined with fork/);
	assert.equal(calls, 0);
	assert.equal(withContext.pool.starts.length, 0);

	await withContext.team.request(invoke, { ...task, type_name: lead.name, role: "Lead" });
	const parent = withContext.pool.starts[0].id;
	await assert.rejects(
		withContext.pool.request(parent, invoke, { ...task, context_ids: ["u1"] }),
		/direct top-level launches/,
	);
	assert.equal(calls, 0);
	assert.equal(withContext.pool.starts.length, 1);
	await withContext.team.close();

	const noAccessor = capture();
	await assert.rejects(noAccessor.team.request(invoke, { ...task, context_ids: ["u1"] }), /not available in this session/);
	assert.equal(noAccessor.pool.starts.length, 0);
	await noAccessor.team.close();

	for (const selected of [() => "  ", () => 42 as unknown as string, () => { throw new Error("bad selected id"); }]) {
		const broken = capture({ context: selected });
		await assert.rejects(broken.team.request(invoke, { ...task, context_ids: ["u1"] }), /not available in this session|bad selected id/);
		assert.equal(broken.pool.starts.length, 0);
		assert.equal(broken.team.rows().length, 0);
		await broken.team.close();
	}
});

test("schema rejects malformed, empty and oversized context_ids before dispatch", async () => {
	let calls = 0;
	const { team, pool } = capture({ context() { calls++; return "quoted"; } });
	for (const context_ids of [[], Array.from({ length: 9 }, (_, i) => `e${i}`), "u1", [1], ["bad id"], [""]]) {
		await assert.rejects(team.request(invoke, { ...task, context_ids }), /Invalid/);
	}
	await assert.rejects(team.request(invoke, { ...task, context_ids: ["e0", "e0"] }), /repeats/);
	assert.equal(calls, 0);
	assert.equal(pool.starts.length, 0);
	await team.close();
});

test("host binding selects context from its own active session branch", async () => {
	const branch = [
		entry("u1", { role: "user", content: "Host branch message.", timestamp: 0 }),
	];
	const tools = new Map<string, ToolDefinition>();
	const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
	const pool = new FakePool();
	const tasks = recordStarts(pool);
	const pi = {
		on: hooks.set.bind(hooks),
		registerCommand() {},
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		getActiveTools: () => active,
		getAllTools: () => [],
		appendEntry() {},
		sendMessage() {},
		setSessionName() {},
	} as unknown as ExtensionAPI;
	bindHost(pi, {
		agentDir: () => join(import.meta.dirname, "__no_such_agent_dir__"),
		pool: options => pool.connect(options),
		workspace: async cwd => ({ cwd, release: async () => undefined }),
	});
	const ctx = {
		cwd: "/project", isProjectTrusted: () => true,
		sessionManager: { getSessionFile: () => undefined, getBranch: () => branch },
		model: { provider: "local", id: "m" }, thinkingLevel: "low", scopedModels: [],
		modelRegistry: { getAvailable: () => [{ provider: "local", id: "m" }] },
	} as unknown as ExtensionContext;
	await hooks.get("session_start")!({}, ctx);
	const call = async (args: unknown) => {
		const result = await tools.get(invoke)!.execute("test", args, undefined, undefined, {} as never);
		const part = result.content[0];
		assert.equal(part.type, "text");
		return JSON.parse(part.text);
	};
	await call({ ...task, prompt: "Use the host context.", context_ids: ["u1"] });
	assert.equal(pool.starts.length, 1);
	assert.ok(tasks[0].startsWith("Use the host context.\n\n"));
	assert.ok(tasks[0].includes("Host branch message."));
	await assert.rejects(call({ ...task, context_ids: ["other-branch"] }), /not on the active branch/);
	assert.equal(pool.starts.length, 1);
	await hooks.get("session_shutdown")!({}, ctx);
});
