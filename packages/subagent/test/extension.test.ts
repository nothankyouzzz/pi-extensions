import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { bindHost, bindWorker } from "../src/index.ts";
import { profiles, loadout } from "../src/profiles.ts";
import { active, FakePool, lead, task } from "./fake.ts";

async function temporary(t: TestContext) {
	const dir = await mkdtemp(join(import.meta.dirname, "fixture-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("user profiles: omitted fields inherit active core, explicit tools narrow it, project definitions stay out", async t => {
	const dir = await temporary(t);
	const warnings: string[] = [];
	assert.deepEqual([...(await profiles(dir, assert.fail)).keys()], ["self", "verifier", "correctness", "compatibility", "tests", "performance", "simplification"]);
	const agents = join(dir, "agents");
	await mkdir(agents);
	await mkdir(join(dir, ".pi", "agents"), { recursive: true });
	const doc = (name: string, fields = "") => `---\nname: ${name}\ndescription: Check changes\n${fields}\n---\nReturn evidence.`;
	await writeFile(join(agents, "worker.md"), doc("worker"));
	await writeFile(join(agents, "reviewer.md"), doc("reviewer", "tools: [read, grep, find, ls]\nmodel: inherit"));
	await writeFile(join(agents, "editor.md"), doc("editor", "tools: read, edit, write\nmodel: local/cheap"));
	await writeFile(join(agents, "safe.md"), doc("safe", "enable_write_tools: false"));
	await writeFile(join(agents, "conflict.md"), doc("self"));
	await writeFile(join(agents, "invalid.md"), doc("broken", "tools: 5"));
	await writeFile(join(dir, ".pi", "agents", "project.md"), doc("project"));
	const found = await profiles(dir, w => warnings.push(w));
	assert.deepEqual([...found.keys()].sort(), ["compatibility", "correctness", "editor", "performance", "reviewer", "safe", "self", "simplification", "tests", "verifier", "worker"]);
	assert.equal(warnings.length, 2);
	const names = new Set(["read", "ls", "write", "bash", "custom"]);
	const core = (name: string) => loadout(found.get(name)!, names, true).tools;
	assert.deepEqual(core("worker"), ["read", "ls", "bash", "write"]);
	assert.deepEqual(core("safe"), ["read", "ls"]);
	assert.deepEqual(core("reviewer"), ["read", "ls"]);
	assert.equal(found.get("reviewer")?.model, undefined);
	assert.equal(found.get("editor")?.model, "local/cheap");
	assert.deepEqual(core("editor"), ["read", "write"]);
});

function fakePi() {
	const tools = new Map<string, ToolDefinition>();
	const commands: string[] = [];
	const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
	const entries: unknown[] = [];
	const messages: unknown[] = [];
	const names: string[] = [];
	const pi = {
		on: hooks.set.bind(hooks),
		registerCommand(name: string) { commands.push(name); },
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		getActiveTools: () => active,
		getAllTools: () => [{ name: "mcp__test__indirect", exposure: "codemode" }, { name: "mcp__test__hidden", exposure: "hidden" }],
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		sendMessage(body: unknown, options: unknown) { messages.push({ body, options }); },
		setSessionName(name: string) { names.push(name); },
	} as unknown as ExtensionAPI;
	async function call(name: string, args: unknown, signal?: AbortSignal) {
		const result = await tools.get(name)!.execute("test", args, signal, undefined, {} as never);
		const part = result.content[0];
		assert.equal(part.type, "text");
		return JSON.parse(part.text);
	}
	return { pi, hooks, tools, commands, entries, messages, names, call };
}

test("the worker default covers self, custom types and pinned files, without mutating warm workers", async t => {
	const dir = await temporary(t);
	await mkdir(join(dir, "agents"));
	await writeFile(join(dir, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Check files\nmodel: other/pinned\n---\nReview.");
	const config = join(dir, "workers.json");
	await writeFile(config, '{"defaultModel":"local/small"}');
	const { pi, hooks, call } = fakePi();
	const pool = new FakePool();
	bindHost(pi, { agentDir: () => dir, pool: pool.connect, workspace: async cwd => ({ cwd, release: async () => undefined }) });
	const ctx = {
		cwd: dir, isProjectTrusted: () => true, sessionManager: { getSessionFile: () => undefined, getBranch: () => [] },
		model: { provider: "local", id: "large" }, thinkingLevel: "high", scopedModels: [],
		modelRegistry: { getAvailable: () => [{ provider: "local", id: "small" }] },
	} as unknown as ExtensionContext;
	await hooks.get("session_start")!({}, ctx);
	await call("define_subagent", lead);
	for (const type_name of ["self", "reviewer", lead.name]) await call("invoke_subagent", { ...task, type_name });
	assert.deepEqual(pool.starts.map(worker => worker.model), ["local/small", "local/small", "local/small"]);
	await writeFile(config, '{"defaultModel":"not/configured"}');
	await assert.rejects(call("invoke_subagent", task), /not available/);
	assert.equal(pool.starts.length, 3);
	await call("invoke_subagent", { ...task, model: "inherit" });
	assert.equal(pool.starts[3].model, "local/large");
	await pool.request(pool.starts[2].id, "invoke_subagent", { ...task, type_name: "reviewer" });
	assert.equal(pool.starts[4].model, "local/small");
	await hooks.get("session_shutdown")!({}, ctx);
});

test("Pi registers only four active schemas, restores definitions by branch and tears down its pool", async t => {
	const dir = await temporary(t);
	const { pi, commands, hooks, tools, call, entries, messages } = fakePi();
	const pool = new FakePool();
	bindHost(pi, {
		agentDir: () => dir, pool: pool.connect,
		workspace: async cwd => ({ cwd, release: async () => undefined }),
	});
	assert.deepEqual(commands, ["subagents"]);
	assert.deepEqual([...tools.keys()], ["define_subagent", "invoke_subagent", "manage_subagents", "send_message"]);
	const fields: Record<string, string[]> = {
		define_subagent: ["name", "description", "system_prompt", "enable_write_tools", "enable_subagent_tools", "enable_mcp_tools"],
		invoke_subagent: ["type_name", "role", "prompt", "workspace", "model", "speed", "fork", "context_ids", "count", "session", "thinking"],
		manage_subagents: ["action", "conversation_ids", "wait_mode", "timeout_ms"],
		send_message: ["recipient", "message"],
	};
	for (const [name, tool] of tools) {
		assert.notEqual(tool.defaultActive, false);
		const schema = tool.parameters as { additionalProperties?: boolean; properties: object };
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(Object.keys(schema.properties), fields[name]);
	}
	let trusted = false;
	const ctx = {
		isProjectTrusted: () => trusted, isIdle: () => true,
		cwd: dir, model: { provider: "local", id: "one" }, scopedModels: [], thinkingLevel: "low",
		sessionManager: { getSessionFile: () => undefined, getBranch: () => entries },
	};
	await hooks.get("session_start")!({}, ctx);
	await hooks.get("session_tree")!({ oldLeafId: "same", newLeafId: "same" }, ctx);
	assert.equal(pool.closed, 0);
	await assert.rejects(call("invoke_subagent", { ...task, workspace: "branch" }), /trust/);
	assert.equal(pool.starts.length, 0);
	trusted = true;
	await assert.rejects(call("invoke_subagent", { ...task, fork: true }), /saved session/);
	await call("define_subagent", { ...lead, enable_mcp_tools: true });
	assert.equal(entries.length, 1);
	await hooks.get("session_tree")!({}, ctx);
	const launched = await call("invoke_subagent", { ...task, type_name: lead.name });
	const worker = pool.starts[0];
	assert.equal(launched.started[0].id, worker.id);
	assert.equal(worker.mcp, true);
	assert.deepEqual(worker.tools.sort(), ["mcp__test__one", "mcp__test__indirect", "codemode", "read", ...tools.keys()].sort());
	pool.settle(worker.id, "Complete");
	assert.deepEqual(messages, [{
		body: { customType: "pi-subagent:reply", display: true, content: `Subagent ${worker.id} (Investigator):\nComplete` },
		options: { triggerTurn: true, deliverAs: "steer" },
	}]);
	await call("send_message", { recipient: worker.id, message: "Continue" });
	await hooks.get("agent_settled")!({ aborted: true }, ctx);
	assert.deepEqual(pool.killed, [worker.id]);
	entries.length = 0;
	await hooks.get("session_tree")!({}, ctx);
	await assert.rejects(call("invoke_subagent", { ...task, type_name: lead.name }), /Unknown type/);
	await hooks.get("session_shutdown")!({}, ctx);
	assert.equal(pool.closed, 3);
	await assert.rejects(call("manage_subagents", { action: "list" }), /not ready/);
});

test("only matching children register delegated tools and forward cancellation, even when loaded twice", async t => {
	const { pi, tools, commands, hooks, call, names } = fakePi();
	const other = fakePi();
	const requests: unknown[] = [];
	const env = { PI_TEAM_ID: "sub-1", PI_TEAM_KIND: "subagent", PI_TEAM_TOOLS: "read,send_message", PI_SUBAGENT_ROLE: "Reader" };
	bindWorker(pi, { ...env, PI_TEAM_KIND: "swarm" });
	assert.equal(tools.size, 0);
	bindWorker(pi, env, async (...args) => { requests.push(args); return { sent: ["parent"] }; });
	t.after(async () => { await hooks.get("session_shutdown")!({}); });
	bindWorker(other.pi, env);
	assert.equal(other.tools.size, 0);
	assert.deepEqual([...tools.keys()], ["send_message"]);
	assert.deepEqual(commands, []);
	await hooks.get("session_start")!({});
	assert.deepEqual(names, ["Reader · sub-1"]);
	assert.deepEqual(hooks.get("cache_warming_decision")!({}), { action: "stop" });
	assert.equal(hooks.get("tool_call")!({ toolName: "read" }), undefined);
	assert.ok(hooks.get("tool_call")!({ toolName: "bash" }));
	const args = { recipient: "parent", message: "No errors" };
	const controller = new AbortController();
	assert.deepEqual(await call("send_message", args, controller.signal), { sent: ["parent"] });
	assert.deepEqual(requests, [["send_message", args, controller.signal]]);
});
