import assert from "node:assert/strict";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import diff from "../../diff/src/index.ts";
import artifacts from "../src/index.ts";
import checks from "../../checks/src/index.ts";
import jobs from "../../jobs/src/index.ts";
import permissions from "../../permissions/src/index.ts";

test("real Pi: recover the start of an evicted log, without exposing full output or bypassing job rules", async t => {
	const h = await agent(t, [artifacts, jobs, permissions]);
	h.codemode();
	const call = await h.script(`
		const {id} = await tools.job_start({command:"echo UNIQUE-HEAD; seq 1 2000"})
		const job = await tools.job_status({id,wait:true,lines:1})
		const ref = job.artifact.id
		const result = await tools.artifacts.search({id:ref,query:"UNIQUE-HEAD"})
		const page = await tools.artifacts.read({id:ref,offset:result.hits[0].offset,limit:11})
		return [ref,job.exitCode,job.output,page.text].join(":")
	`);
	assert.match(call.text, /:0:2000:UNIQUE-HEAD/);
	const id = call.text.match(/a-[a-f0-9-]{36}/)?.[0];
	assert.ok(id);
	assert.ok(!h.declared().includes("artifacts__read"));
	await h.command("permissions", "add deny monitor_read");
	const denied = await h.script(`return await tools.artifacts.read({id:"${id}"})`);
	assert.match(denied.text, /Blocked by permissions/);
	assert.doesNotMatch(denied.text, /UNIQUE-HEAD/);
});

test("expired artifacts disappear from job and verification projections without losing the exit", async t => {
	const h = await agent(t, [jobs, artifacts, checks]);
	const verify = await h.call("verify", { checks: [{ name: "first", command: "seq 1 8000" }] });
	const id = verify.text.match(/artifact (a-[\w-]+)/)?.[1];
	const job = verify.text.match(/\bj\d+\b/)?.[0];
	assert.ok(job && id, verify.text);
	// Evict the first object with independent Bash results, not job registry pressure.
	h.codemode();
	await h.script('for(let i=0;i<20;i++) await tools.bash({command:"seq 1 8000"})');
	const read = await h.call("job_status", { id: job, lines: 1 });
	assert.equal(read.error, false);
	assert.ok(!JSON.stringify(read).includes(id));
	assert.match(read.text, /artifact expired/);
	assert.ok(!JSON.stringify(await h.call("job_status")).includes(id));
	const later = await h.call("verify");
	assert.ok(!JSON.stringify(later).includes(id));
	assert.match(later.text, /artifact expired/);
	assert.match(later.text, /first · passed/);
});

test("shell and patch artifacts inherit their own source grants, not an unrelated job grant", async t => {
	const h = await agent(t, [permissions, artifacts, diff]);
	h.codemode();
	const direct = await h.call("bash", { command: "seq 1 8000; exit 3" });
	assert.equal(direct.error, true);
	assert.match(direct.text, /Artifact a-/);
	assert.match(direct.text, /exited with code 3/);
	assert.ok(direct.text.length < 9000, "direct calls only receive the tail");
	const large = await h.script('const r=await tools.bash({command:"seq 1 8000"}); return r.artifact.id');
	const id = large.text.match(/a-[a-f0-9-]{36}/)?.[0];
	assert.ok(id, large.text);
	const page = 'return (await tools.artifacts.read({id:"' + id + '",limit:5})).text';
	assert.match((await h.script(page)).text, /1\n2/);
	await h.command("permissions", "add deny shell.execute");
	assert.match((await h.script(page)).text, /Blocked by permissions/);
	writeFileSync(join(h.cwd, "source.txt"), "a line\n".repeat(900) + "patch-tail\n");
	const patch = await h.script('return (await tools.change_summary({path:"source.txt"})).artifact.id');
	const ref = patch.text.match(/a-[a-f0-9-]{36}/)?.[0];
	assert.ok(ref, patch.text);
	const search = 'return (await tools.artifacts.search({id:"' + ref + '", query:"patch-tail"})).hits.length';
	assert.match((await h.script(search)).text, /\n1/);
	await h.command("permissions", "add deny change_summary");
	assert.match((await h.script(search)).text, /Blocked by permissions/);
});
