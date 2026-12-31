import assert from "node:assert/strict";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import checks from "../src/index.ts";
import jobs from "../../jobs/src/index.ts";
import permissions from "../../permissions/src/index.ts";

test("real Pi: independent exits, nested permissions, freshness and no duplicate completion", async t => {
	const h = await agent(t, [permissions, jobs, checks]);
	const result = await h.call("verify", { checks: [
		{ name: "types", command: "exit 4" }, { name: "tests", command: "printf ok" },
	] });
	assert.match(result.text, /types · failed.*exit 4/);
	assert.match(result.text, /tests · passed.*exit 0/);
	assert.equal(h.results.filter(e => e.toolName === "job_start" && e.parentToolCallId).length, 2);
	assert.ok(!h.sm.getBranch().some(e => e.type === "custom_message" && e.customType === "job-results"));
	writeFileSync(join(h.cwd, "source.txt"), "another revision");
	assert.match((await h.call("verify")).text, /tests · stale/);
	await h.command("permissions", "add deny shell.execute");
	const blocked = await h.call("verify", { checks: [{ name: "blocked", command: "touch marker" }] });
	assert.match(blocked.text, /blocked · unavailable/);
	assert.ok(!existsSync(join(h.cwd, "marker")));
});

test("reject duplicate trimmed names before launch, and stop a declined batch before the next job", async t => {
	const h = await agent(t, [permissions, jobs, checks]);
	const check = { name: "types", command: "true" };
	const first = await h.call("verify", { checks: [check] });
	assert.match(first.text, /types · passed/);
	const invalid = await h.call("verify", { checks: [check, { ...check, name: " types " }] });
	assert.match(invalid.text, /distinct/);
	assert.ok(!h.results.some(e => e.toolName === "job_start"));
	assert.deepEqual((await h.call("verify")).data, first.data);
	await h.command("permissions", "add deny job_status");
	const stopped = await h.call("verify", { checks: [check, { name: "second", command: "touch unexpected" }] });
	assert.match(stopped.text, /types · unavailable/);
	assert.match(stopped.text, /second · unavailable/);
	assert.equal(h.results.filter(e => e.toolName === "job_start").length, 1);
	// Denying the status lookup does not cancel the job already launched.
	await h.command("permissions", "remove job_status");
	assert.equal((await h.call("job_status", { wait: true })).error, false);
	assert.ok(!existsSync(join(h.cwd, "unexpected")));
});

test("viewing a stale checkout never replaces the successful run's evidence", async t => {
	const h = await agent(t, [jobs, checks]);
	const first = await h.call("verify", { checks: [{ name: "types", command: "true" }] });
	assert.match(first.text, /types · passed/);
	const transient = join(h.cwd, "temporary");
	writeFileSync(transient, "untracked");
	await h.command("checks", "");
	assert.match(h.notices.at(-1)!, /types · stale/);
	rmSync(transient);
	assert.deepEqual((await h.call("verify")).data, first.data);
	assert.equal(h.results.filter(e => e.toolName === "job_start").length, 0);
});

test("a failure includes the bounded diagnostic already read; later views obey current permissions", async t => {
	const h = await agent(t, [permissions, jobs, checks]);
	const result = await h.call("verify", { checks: [{ name: "test", command: "printf 'expected 42, got 0'; exit 7" }] });
	assert.match(result.text, /expected 42, got 0/);
	assert.match(JSON.stringify(result.data), /expected 42, got 0/);
	assert.equal(h.results.filter(e => e.toolName === "job_status").length, 1);
	await h.command("permissions", "add deny job_status");
	const later = await h.call("verify");
	assert.match(later.text, /failed/);
	assert.doesNotMatch(JSON.stringify(later), /expected 42/);
});

test("a successful mutating command is stale and an uncommitted repository is not verified", async t => {
	const h = await agent(t, [jobs, checks]);
	const result = await h.call("verify", { checks: [{ name: "mutate", command: "echo change >> source.txt" }] });
	assert.match(result.text, /mutate · stale/);
	await h.command("checks", "");
	assert.match(h.notices.at(-1)!, /mutate · stale/);
	renameSync(join(h.cwd, ".git"), join(h.home, "git-backup"));
	assert.match((await h.call("verify", { checks: [{ name: "no repo", command: "true" }] })).text, /no repo · unavailable/);
});
