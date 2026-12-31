import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { offerJobPermission } from "@nothankyouzzz/pi-kit/extension";
import { commandContext, createHarness, tempDir, waitUntil } from "./helpers.ts";

function setup(t: TestContext) {
	const h = createHarness(t);
	const { ctx } = h.context(tempDir(t));
	h.emit("session_start", {}, ctx);
	t.after(() => { h.emit("session_shutdown", {}, ctx); });
	const call = (name: string, args: object) => h.tool(name).execute("call", args, undefined, undefined, ctx);
	const started = async (command: string) => (await call("job_start", { command })).details!.job.id as string;
	const finished = (id: string) => waitUntil(() => h.activity.some(e => e.id === id && e.state !== "running"));
	const boundary = (outcome = "completed") => h.emit("turn_end", { outcome, entries: [{ type: "custom", customType: "prior" }] }, ctx) as
		{ entries: { customType: string; content: string }[]; continue: boolean } | undefined;
	return { ...h, ctx, call, started, finished, boundary };
}

test("returns once after ordinary tools, coalesces results, and never forwards user jobs", async t => {
	const h = setup(t);
	assert.deepEqual([...h.tools.keys()], ["job_start", "job_status", "job_stop"]);
	await h.command("jobs").handler("start printf local-only", commandContext(h.ctx));
	const a = await h.started("printf success");
	const b = await h.started("printf failure; exit 3");
	await Promise.all([a, b].map(h.finished));
	const delivery = h.boundary()!;
	assert.equal(delivery.continue, true);
	assert.deepEqual(delivery.entries.map(e => e.customType), ["prior", "job-results"]);
	const text = delivery.entries[1].content;
	assert.match(text, /success/);
	assert.match(text, /failure/);
	assert.match(text, /exit 3/);
	assert.doesNotMatch(text, /local-only/);
	assert.equal(h.boundary(), undefined);
	assert.equal(h.emit("before_agent_start", {}, h.ctx), undefined);
	assert.equal(h.messages.length, 0);
});

test("an explicit read or wait consumes the matching result, including a job already done at wait-all", async t => {
	const h = setup(t);
	const first = await h.started("printf one");
	await h.finished(first);
	await h.call("job_status", { id: first });
	const second = await h.started("printf two");
	await h.finished(second);
	await h.started("sleep 0.1; printf three");
	const result = await h.call("job_status", { wait: true });
	assert.equal(result.details!.jobs.length, 2);
	assert.match(JSON.stringify(result.content), /two[\s\S]*three/);
	assert.equal(h.boundary(), undefined);
	assert.deepEqual((await h.call("job_status", { wait: true })).details!.jobs, []);
});

test("idle and interrupted completions do not wake; a reset drops undelivered results", async t => {
	const h = setup(t);
	await h.finished(await h.started("printf deferred"));
	assert.equal(h.boundary("aborted"), undefined);
	assert.equal(h.messages.length, 0);
	assert.match(JSON.stringify(h.emit("before_agent_start", {}, h.ctx)), /deferred/);
	assert.equal(h.boundary(), undefined);
	await h.finished(await h.started("printf previous-branch"));
	h.emit("session_tree", {}, h.ctx);
	assert.equal(h.emit("before_agent_start", {}, h.ctx), undefined);
	assert.equal(h.boundary(), undefined);
});

test("a restricted status tool never leaks command text or output through automatic delivery", async t => {
	const h = setup(t);
	const id = await h.started("printf private");
	await h.finished(id);
	h.pi.getActiveTools = () => ["job_start"];
	const notice = h.boundary()!.entries[1].content;
	assert.ok(notice.includes(id));
	assert.doesNotMatch(notice, /printf|private/);
});

test("an ask rule withholds automatic logs and does not prompt in the background", async t => {
	const h = setup(t);
	offerJobPermission(h.pi, (_ctx, tool) => ({ decision: tool === "job_status" ? "ask" : "allow", reason: "local" }));
	await h.finished(await h.started("printf private"));
	const message = h.boundary()!.entries[1].content;
	assert.match(message, /exit 0/);
	assert.doesNotMatch(message, /printf|private/);
});

test("history eviction does not acknowledge the first failed call, even on a later permission change", async t => {
	const h = setup(t);
	const failed = await h.started("printf failure-marker; exit 9");
	await h.finished(failed);
	for (let n = 0; n < 20; n++) await h.finished(await h.started("true"));
	const list = await h.call("job_status", {});
	assert.equal(list.details!.jobs.length, 20);
	assert.ok(!list.details!.jobs.some((j: { id: string }) => j.id === failed));
	offerJobPermission(h.pi, () => ({ decision: "deny", reason: "changed" }));
	const text = h.boundary()!.entries[1].content;
	assert.ok(text.includes(failed + " · failed · exit 9"));
	assert.doesNotMatch(text, /failure-marker|printf/);
	assert.equal(h.boundary(), undefined);
});

test("a failed receipt survives log eviction and reaches the next prompt exactly once", async t => {
	const h = setup(t);
	const failed = await h.started("echo first-error; exit 9");
	await h.finished(failed);
	for (let n = 0; n < 20; n++) await h.finished(await h.started("true"));
	const next = h.emit("before_agent_start", {}, h.ctx) as { message: { content: string } };
	const text = next.message.content;
	assert.ok(text.includes(failed + " failed"));
	assert.match(text, /exit 9[^]*first-error/);
	assert.equal(text.match(/Background result/g)?.length, 21);
	assert.equal(h.boundary(), undefined);
	assert.equal(h.emit("before_agent_start", {}, h.ctx), undefined);
});

test("wait-all can consume an evicted receipt without re-delivering it", async t => {
	const h = setup(t);
	const failed = await h.started("printf failure-marker; exit 7");
	await h.finished(failed);
	for (let n = 0; n < 20; n++) await h.finished(await h.started("true"));
	const read = await h.call("job_status", { wait: true });
	assert.equal(read.details!.jobs.length, 21);
	assert.match(JSON.stringify(read.structuredContent), /failure-marker/);
	assert.equal(h.boundary(), undefined);
});

test("actual reset clears even receipts evicted from the job list", async t => {
	const h = setup(t);
	for (let n = 0; n < 21; n++) await h.finished(await h.started("true"));
	h.emit("session_tree", { oldLeafId: "a", newLeafId: "b" }, h.ctx);
	assert.equal(h.boundary(), undefined);
	assert.equal(h.emit("before_agent_start", {}, h.ctx), undefined);
});

test("a same-leaf tree event does not cancel a running command", async t => {
	const h = setup(t);
	const id = await h.started("sleep 0.1; printf ok");
	h.emit("session_tree", { oldLeafId: "a", newLeafId: "a" }, h.ctx);
	assert.equal((await h.call("job_status", { id, wait: true })).details!.job.status, "done");
});

test("timeout is expressed in seconds, and a stopped job has no second callback", async t => {
	const h = setup(t);
	const id = (await h.call("job_start", { command: "sleep 30", timeout: 1 })).details!.job.id;
	assert.equal((await h.call("job_status", { id, wait: true })).details!.job.status, "timed_out");
	await h.call("job_stop", { id: await h.started("sleep 30") });
	assert.equal(h.boundary(), undefined);
});
