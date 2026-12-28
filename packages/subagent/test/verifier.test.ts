import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadout, profiles } from "../src/profiles.ts";
import { Team } from "../src/team.ts";
import { verifier } from "../src/verifier.ts";
import { FakePool } from "./fake.ts";

async function temporary(t: TestContext) {
	const dir = await mkdtemp(join(import.meta.dirname, "fixture-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const doc = (name: string, fields = "", body = "Inspect the evidence.") =>
	`---\nname: ${name}\ndescription: Custom ${name} description\n${fields}\n---\n${body}`;

const allTools = [
	"read", "find", "ls", "grep", "bash", "powershell", "write", "edit",
	"mcp__test__one", "codemode", "tool_search", "list_mcp_resources",
	"dangerous_custom", "manage_subagents", "send_message", "define_subagent", "invoke_subagent",
];

test("built-in verifier exists without agent files and stays read-only, MCP-free and non-delegating", async t => {
	const dir = await temporary(t);
	const found = await profiles(dir, assert.fail);
	assert.equal(found.get("verifier"), verifier);
	assert.equal(verifier.enable_write_tools, false);
	assert.equal(verifier.enable_subagent_tools, false);
	assert.equal(verifier.enable_mcp_tools, false);
	assert.deepEqual(verifier.tools, ["read", "find", "ls", "grep"]);
	assert.match(verifier.system_prompt, /original requirement/i);
	assert.match(verifier.system_prompt, /cold start/i);
	assert.match(verifier.system_prompt, /\/reload/);
	assert.match(verifier.system_prompt, /Do not fabricate/i);
	const access = loadout(verifier, new Set(allTools), true);
	assert.equal(access.mcp, false);
	assert.deepEqual(access.tools.sort(), ["find", "grep", "ls", "manage_subagents", "read", "send_message"]);
	await assert.rejects(readdir(join(dir, "agents")), { code: "ENOENT" });
});

test("explicit invoke_subagent type_name verifier launches a restricted worker that cannot delegate", async t => {
	const dir = await temporary(t);
	const found = await profiles(dir, assert.fail);
	const pool = new FakePool();
	const releases: string[] = [];
	const team = new Team({
		pool: pool.connect,
		profiles: found,
		root: () => ({ cwd: "/project", tools: new Set(allTools), select: () => ({ model: "local/m", thinking: "high" }) }),
		workspace: async (cwd, _mode, id) => ({ cwd, release: async () => { releases.push(id); return undefined; } }),
		persist() { assert.fail("Unexpected persist"); }, warn: assert.fail, announce: assert.fail,
	});
	const listed = await team.request("manage_subagents", { action: "list" }) as { types: { name: string }[] };
	assert.ok(listed.types.some(type => type.name === "verifier"));
	const launched = await team.request("invoke_subagent", {
		type_name: "verifier", role: "Verifier", prompt: "Verify the original requirement using the captured evidence.",
	}) as { started: { id: string }[] };
	const worker = pool.starts[0];
	assert.equal(launched.started[0].id, worker.id);
	assert.equal(worker.mcp, false);
	assert.deepEqual(worker.tools.sort(), ["find", "grep", "ls", "manage_subagents", "read", "send_message"]);
	assert.match(worker.system, /independent verifier/i);
	assert.match(worker.system, /original requirement/i);
	await assert.rejects(pool.request(worker.id, "invoke_subagent", { type_name: "self", role: "Nested", prompt: "Do more." }), /Not delegated/);
	await assert.rejects(pool.request(worker.id, "define_subagent", { name: "nested", description: "Not allowed", system_prompt: "Nope." }), /Not delegated/);
	await team.close();
	assert.deepEqual(releases, [worker.id]);
});

test("user agent files override the built-in verifier while duplicate, invalid and self files are handled", async t => {
	const dir = await temporary(t);
	const agents = join(dir, "agents");
	await mkdir(agents);
	await writeFile(join(agents, "custom.md"), doc("verifier", "tools: [read, grep]", "CUSTOM VERIFIER INSTRUCTIONS"));
	const warnings: string[] = [];
	const overridden = await profiles(dir, warning => warnings.push(warning));
	assert.deepEqual(warnings, []);
	assert.equal(overridden.get("verifier")?.description, "Custom verifier description");
	assert.equal(overridden.get("verifier")?.system_prompt, "CUSTOM VERIFIER INSTRUCTIONS");
	assert.deepEqual(overridden.get("verifier")?.tools, ["read", "grep"]);

	const duplicate = await temporary(t);
	const duplicateAgents = join(duplicate, "agents");
	await mkdir(duplicateAgents);
	await writeFile(join(duplicateAgents, "a.md"), doc("verifier", "", "FIRST"));
	await writeFile(join(duplicateAgents, "b.md"), doc("verifier", "", "SECOND"));
	await writeFile(join(duplicateAgents, "c.md"), doc("self"));
	const duplicateWarnings: string[] = [];
	const deduped = await profiles(duplicate, warning => duplicateWarnings.push(warning));
	assert.equal(duplicateWarnings.length, 2);
	assert.equal(deduped.get("verifier")?.system_prompt, "FIRST");
	assert.equal(deduped.get("self")?.name, "self");

	const invalid = await temporary(t);
	const invalidAgents = join(invalid, "agents");
	await mkdir(invalidAgents);
	await writeFile(join(invalidAgents, "verifier.md"), doc("verifier", "tools: 5"));
	const invalidWarnings: string[] = [];
	const kept = await profiles(invalid, warning => invalidWarnings.push(warning));
	assert.equal(invalidWarnings.length, 1);
	assert.equal(kept.get("verifier"), verifier);
});
