import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadout, profiles } from "../src/profiles.ts";
import { reviewers } from "../src/reviewers.ts";
import { Team } from "../src/team.ts";
import { FakePool } from "./fake.ts";

async function temporary(t: TestContext) {
	const dir = await mkdtemp(join(import.meta.dirname, "fixture-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const doc = (name: string, fields = "", body = "CUSTOM INSTRUCTIONS") =>
	`---\nname: ${name}\ndescription: Custom ${name} description\n${fields}\n---\n${body}`;

const allTools = [
	"read", "find", "ls", "grep", "bash", "powershell", "write", "edit",
	"mcp__test__one", "codemode", "tool_search", "list_mcp_resources",
	"dangerous_custom", "manage_subagents", "send_message", "define_subagent", "invoke_subagent",
];

const readOnlyTools = ["find", "grep", "ls", "manage_subagents", "read", "send_message"];

test("built-in reviewer profiles share a read-only baseline with role-specific focus", async t => {
	const dir = await temporary(t);
	const found = await profiles(dir, assert.fail);
	assert.deepEqual(reviewers.map(profile => profile.name), ["correctness", "compatibility", "tests", "performance", "simplification"]);
	for (const profile of reviewers) {
		assert.equal(found.get(profile.name), profile);
		assert.equal(profile.enable_write_tools, false);
		assert.equal(profile.enable_subagent_tools, false);
		assert.equal(profile.enable_mcp_tools, false);
		assert.deepEqual(profile.tools, ["read", "find", "ls", "grep"]);
		assert.match(profile.system_prompt, /read-only reviewer/i);
		assert.match(profile.system_prompt, /reproduction/i);
		assert.match(profile.system_prompt, /confidence \(high\/medium\/low\)/);
		assert.match(profile.system_prompt, /Deduplicate/i);
		assert.match(profile.system_prompt, /no shell, MCP or nested-agent/i);
		const access = loadout(profile, new Set(allTools), true);
		assert.equal(access.mcp, false);
		assert.deepEqual(access.tools.sort(), readOnlyTools);
	}
	const baselines = new Set(reviewers.map(profile => profile.system_prompt.split("\n\nYour focus:")[0]));
	const focuses = new Set(reviewers.map(profile => profile.system_prompt.split("Your focus:")[1]));
	assert.equal(baselines.size, 1);
	assert.equal(focuses.size, reviewers.length);
	await assert.rejects(readdir(join(dir, "agents")), { code: "ENOENT" });
});

test("reviewer roles launch only via explicit invoke_subagent type_name and cannot delegate", async t => {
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
	for (const name of [...reviewers.map(profile => profile.name), "verifier"]) {
		assert.ok(listed.types.some(type => type.name === name), `missing type ${name}`);
	}
	for (const profile of reviewers) {
		await team.request("invoke_subagent", {
			type_name: profile.name, role: `Review ${profile.name}`, prompt: "Review the change against the stated requirement.",
		});
		const worker = pool.starts.at(-1)!;
		assert.equal(worker.mcp, false);
		assert.deepEqual(worker.tools.sort(), readOnlyTools);
		assert.match(worker.system, /Your focus:/);
		assert.match(worker.system, /read-only reviewer/i);
	}
	const first = pool.starts[0];
	await assert.rejects(pool.request(first.id, "invoke_subagent", { type_name: "self", role: "Nested", prompt: "Do more." }), /Not delegated/);
	await assert.rejects(pool.request(first.id, "define_subagent", { name: "nested", description: "Not allowed", system_prompt: "Nope." }), /Not delegated/);
	await assert.rejects(team.request("define_subagent", { name: "correctness", description: "Duplicate", system_prompt: "Nope." }), /already exists/);
	await team.close();
	assert.equal(releases.length, reviewers.length);
});

test("user agent files override built-in reviewer profiles while duplicates and invalid files warn", async t => {
	const dir = await temporary(t);
	const agents = join(dir, "agents");
	await mkdir(agents);
	for (const [index, profile] of reviewers.entries()) {
		await writeFile(join(agents, `r${index}.md`), doc(profile.name, "tools: [read, grep]", `CUSTOM ${profile.name}`));
	}
	const warnings: string[] = [];
	const overridden = await profiles(dir, warning => warnings.push(warning));
	assert.deepEqual(warnings, []);
	for (const profile of reviewers) {
		assert.equal(overridden.get(profile.name)?.description, `Custom ${profile.name} description`);
		assert.equal(overridden.get(profile.name)?.system_prompt, `CUSTOM ${profile.name}`);
		assert.deepEqual(overridden.get(profile.name)?.tools, ["read", "grep"]);
	}

	const duplicate = await temporary(t);
	const duplicateAgents = join(duplicate, "agents");
	await mkdir(duplicateAgents);
	await writeFile(join(duplicateAgents, "a.md"), doc("performance", "tools: [read]", "FIRST"));
	await writeFile(join(duplicateAgents, "b.md"), doc("performance", "tools: [read]", "SECOND"));
	const duplicateWarnings: string[] = [];
	const deduped = await profiles(duplicate, warning => duplicateWarnings.push(warning));
	assert.equal(duplicateWarnings.length, 1);
	assert.equal(deduped.get("performance")?.system_prompt, "FIRST");

	const invalid = await temporary(t);
	const invalidAgents = join(invalid, "agents");
	await mkdir(invalidAgents);
	await writeFile(join(invalidAgents, "compatibility.md"), doc("compatibility", "tools: 5"));
	const invalidWarnings: string[] = [];
	const kept = await profiles(invalid, warning => invalidWarnings.push(warning));
	assert.equal(invalidWarnings.length, 1);
	assert.equal(kept.get("compatibility"), reviewers.find(profile => profile.name === "compatibility"));
});
