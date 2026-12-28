import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";
import { launch, template } from "../src/launch.ts";

// Only capture registration and invoke tool entry points. No CLI, provider or real workspace.
function host() {
	const events = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
	const commands: string[] = [];
	const tools = new Map<string, { execute(id: string, input: unknown): Promise<{ content: { text: string }[] }> }>();
	const pi = {
		on: events.set.bind(events),
		registerCommand(name: string) { commands.push(name); },
		registerTool(tool: { name: string; execute: Parameters<typeof tools.set>[1]["execute"] }) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI;
	register(pi);
	const execute = async (name: string, input: unknown) => JSON.parse((await tools.get(name)!.execute("id", input)).content[0].text);
	return { events, commands, tools, execute };
}

test("coordinator resets the board on tree navigation and shutdown", async () => {
	delete process.env.PI_AGENT_ROLE;
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SWARM_MEMBER;
	const { events, commands, execute } = host();
	assert.deepEqual(commands, ["swarm"]);
	await events.get("session_start")!({}, {});
	await execute("post_message", { message: "fixture" });
	assert.equal((await execute("read_board", {})).latest, 1);
	await events.get("session_tree")!({ oldLeafId: "before", newLeafId: "after" }, {});
	assert.equal((await execute("read_board", {})).latest, 0);
	await events.get("session_shutdown")!({});
	await assert.rejects(execute("read_board", {}), /not active/);
});

test("only matching children register IPC tools, once, and late tool calls are guarded", t => {
	process.env.PI_AGENT_ROLE = "worker";
	process.env.PI_TEAM_KIND = "subagent";
	process.env.PI_TEAM_ID = "reader";
	process.env.PI_TEAM_TOOLS = "swarm,post_message,read_board,read";
	t.after(() => {
		delete process.env.PI_AGENT_ROLE;
		delete process.env.PI_TEAM_KIND;
		delete process.env.PI_TEAM_ID;
		delete process.env.PI_TEAM_TOOLS;
	});
	assert.equal(host().tools.size, 0);
	process.env.PI_TEAM_KIND = "swarm";
	const { events, tools, commands } = host();
	assert.deepEqual([...tools.keys()].sort(), ["post_message", "read_board", "swarm"]);
	assert.deepEqual(commands, []);
	assert.equal(host().tools.size, 0);
	assert.deepEqual(events.get("cache_warming_decision")!({}), { action: "stop" });
	const systemPromptOptions = { selectedTools: ["read", "late", "post_message"] };
	events.get("before_agent_start")!({ systemPromptOptions });
	assert.deepEqual(systemPromptOptions.selectedTools, ["read", "post_message"]);
	const check = events.get("tool_call")!;
	assert.equal(check({ toolName: "read" }), undefined);
	assert.ok((check({ toolName: "write" }) as { block: boolean }).block);
	events.get("session_shutdown")!({});
});

test("user template lookup accepts one bounded named file, not paths or symlinks", async t => {
	const root = await mkdtemp(join(tmpdir(), "swarm-template-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "reader.md");
	await writeFile(path, "---\ntools: read, grep\nmodel: local/cheap\n---\nUse examples.\n");
	assert.deepEqual(await template(root, "reader"), {
		tools: ["read", "grep"], model: "local/cheap", instructions: "Use examples.",
	});
	await assert.rejects(template(root, "../reader"), /Invalid agent/);
	if (process.platform !== "win32") {
		await symlink(path, join(root, "link.md"));
		await assert.rejects(template(root, "link"));
	}
	await writeFile(path, "---\ntools: 5\n---\nTest");
	await assert.rejects(template(root, "reader"), /Invalid tools/);
	await writeFile(path, "---\nmodel: inherit\nenable_write_tools: false\ntools: read, bash\n---\nOnly inspect");
	assert.deepEqual(await template(root, "reader"), { model: undefined, instructions: "Only inspect", tools: ["read"] });
});

test("launch respects project trust, active built-ins and scoped models", async t => {
	const agentDir = await mkdtemp(join(tmpdir(), "swarm-defaults-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const ctx = {
		cwd: "/fixture", model: { provider: "local", id: "one" },
		scopedModels: [{ model: { provider: "local", id: "one" }, thinkingLevel: "low" }],
		isProjectTrusted: () => true, sessionManager: { getSessionFile: () => undefined },
	} as unknown as ExtensionContext;
	const active = ["read", "swarm", "subagent", "other", "read_board"];
	const config = await launch(ctx, active, { action: "add" }, agentDir);
	assert.deepEqual(config.tools, ["read", "swarm", "read_board"]);
	assert.equal(config.model, "local/one");
	assert.equal(config.thinking, "low");
	await mkdir(join(agentDir, "agents"));
	await writeFile(join(agentDir, "agents", "reader.md"), "---\nmodel: old/pin\n---\nInspect");
	await writeFile(join(agentDir, "workers.json"), '{"defaultModel":"local/one"}');
	const request = { action: "add", agent: "reader" } as const;
	assert.equal((await launch(ctx, active, request, agentDir)).model, "local/one");
	await writeFile(join(agentDir, "workers.json"), '{"defaultModel":"missing/model"}');
	await assert.rejects(launch(ctx, active, request, agentDir), /not available/);
	assert.equal((await launch(ctx, active, { ...request, model: "inherit" }, agentDir)).model, "local/one");
	await assert.rejects(launch(ctx, active, { action: "add", model: "local/two" }), /available/);
	await assert.rejects(launch(ctx, active, { action: "add", fork: true }), /saved session/);
	await assert.rejects(launch({ ...ctx, isProjectTrusted: () => false }, active, { action: "add" }), /Trust/);
});
