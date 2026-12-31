import assert from "node:assert/strict";
import test from "node:test";
import { coordinator } from "../src/board.ts";
import { fixture, launch } from "./fixture.ts";

test("quiet completion keeps board results while preserving alerts and failures", async () => {
	const { swarm, add, settle, notices } = fixture(false);
	await add("editor");
	settle("editor", "Quiet result");
	assert.equal(notices.length, 0);
	assert.equal(swarm.board.history[0].message, "Quiet result");
	await add("other");
	await swarm.post("other", { message: "@coordinator blocked" });
	settle("other", "", "Failed");
	assert.deepEqual(notices.map(e => e.kind), ["post", "failure"]);
});

test("worker waits and status use small previews with an exact public board reference", async () => {
	const { swarm, add, settle } = fixture();
	await add("editor");
	const report = "Passed\n" + "结果".repeat(900) + "\nfull details";
	const waiting = swarm.wait({ name: "editor" });
	settle("editor", report);
	const snapshot = swarm.status("editor").workers[0];
	assert.ok(snapshot.result && snapshot.result.length <= 96);
	assert.doesNotMatch(JSON.stringify(await waiting), /full details/);
	assert.equal(swarm.board.read(coordinator, { id: snapshot.report }).messages[0].message, report);
});

test("batch reserves unique names and sends disjoint tasks to parallel worktrees", async () => {
	const { swarm, started, opened } = fixture();
	const request = { action: "add", name: "review", brief: "Read only", tasks: ["Audit styles", "Check tests"], workspace: "branch" } as const;
	const input = { ...request, tasks: [...request.tasks] };
	await assert.rejects(swarm.manage({ ...input, n: 1 }, { launch }), /one task/);
	assert.equal(opened.length, 0);
	const adding = swarm.manage(input, { launch });
	await assert.rejects(swarm.manage(input, { launch }), /already exists/);
	await adding;
	assert.deepEqual(started.map(s => s.config.cwd), ["/fixture/review-1", "/fixture/review-2"]);
	assert.match(started[0].task, /review-2.*\nRead only\nShard 1 of 2.*Audit styles/);
	assert.doesNotMatch(started[0].task, /Check tests/);
	assert.match(started[1].task, /Shard 2 of 2.*Check tests/);
	assert.equal(swarm.status().workers[1].branch, "local/review-2");
	assert.equal(started[0].config.kind, "swarm");
	assert.equal(started[0].config.fork, undefined);
});

test("explicit acceleration applies to the whole add batch and pins the worker model", async () => {
	const { swarm, started, settle, add } = fixture();
	await swarm.manage({ action: "add", name: "quick", brief: "Check", n: 2, speed: "ultrafast" }, { launch });
	assert.deepEqual(started.map(s => s.config.speed), ["ultrafast", "ultrafast"]);
	assert.equal(swarm.status("quick-1").workers[0].speed, "ultrafast");
	settle("quick-1");
	await assert.rejects(swarm.manage({ action: "model", name: "quick-1", model: "local/two" }), /accelerated/);
	await assert.rejects(swarm.manage({ action: "status", speed: "fast" }), /only available for add/);
	await add("ordinary");
	assert.equal(started[2].config.speed, undefined);
	await swarm.manage({ action: "add", name: "base", brief: "Check", speed: "standard" }, { launch });
	assert.equal(started[3].config.speed, "standard");
	settle("base");
	await swarm.manage({ action: "model", name: "base", model: "local/two" }, { models: ["local/two"] });
	await swarm.dispose();
});

test("only specifically authorized runs can access shared tasks through host-bound identity", async () => {
	const { swarm, add, request, started, settle } = fixture();
	await add("other");
	await assert.rejects(request("other", "swarm", { action: "task_list" }), /No tasks/);
	const input = { action: "add" as const, name: "test", brief: "review", share_tasks: ["Run tests"] };
	await assert.rejects(swarm.manage(input, { launch }), /pi-tasks/);
	await swarm.manage(input, { launch: { ...launch, context: "quoted reference", shared: (...args) => args } });
	assert.match(started[1].task, /quoted reference/);
	assert.deepEqual(await request("test", "swarm", { action: "task_claim", name: "other", task: "Run tests" }),
		["test", "claim", "Run tests"]);
	settle("test");
	await assert.rejects(request("test", "swarm", { action: "task_list" }), /active worker/);
});

test("worker IPC binds identity, enforces permissions and rejects malformed payloads", async () => {
	const { swarm, add, request, settle } = fixture();
	await add("runner");
	await swarm.manage({ action: "channel", op: "create", channel: "docs" });
	await assert.rejects(request("runner", "swarm", { action: "kill", all: true }), /coordinator-only/);
	await assert.rejects(request("runner", "swarm", { action: "channel", op: "archive", channel: "docs" }), /coordinator-only/);
	await assert.rejects(request("runner", "swarm", { action: "channel", op: "subscribe", channel: "docs", name: "other" }), /own/);
	await assert.rejects(request("runner", "post_message", { author: "coordinator", message: "spoof" }), /coordinator-only/);
	await assert.rejects(request("runner", "read_board", { limit: 500 }), /coordinator-only/);
	await assert.rejects(request("runner", "swarm_wait", {}), /coordinator-only/);
	await request("runner", "swarm", { action: "channel", op: "subscribe", channel: "docs" });
	assert.deepEqual(swarm.board.subscriptions("runner"), ["general", "docs"]);
	await request("runner", "post_message", { message: "baseline" });
	assert.equal(swarm.board.history[0].author, "runner");
	assert.deepEqual(await request("runner", "read_board", {}), swarm.board.read("runner", {}));
	settle("runner");
	await assert.rejects(request("runner", "post_message", { message: "late" }), /active worker/);
});

test("public posts are silent; busy mentions collect once and idle mentions wake with relevant context", async () => {
	const { swarm, add, request, settle, sent } = fixture();
	await add("dev");
	await add("qa");
	await swarm.manage({ action: "channel", op: "create", channel: "ops" });
	await request("dev", "post_message", { message: "use this context" });
	await request("dev", "post_message", { message: "not subscribed", channel: "ops" });
	const first = { message: "@qa check A", targets: ["QA"] };
	await request("dev", "post_message", first);
	await request("dev", "post_message", first);
	await request("dev", "post_message", { message: "check B", targets: ["qa"] });
	assert.equal(swarm.status("qa").workers[0].pending, 2);
	assert.equal(sent.length, 0);
	settle("qa", "nothing for @dev");
	assert.deepEqual(sent.map(s => s.id), ["qa"]);
	assert.match(sent[0].text, /use this context.*\n.*check A.*check B/);
	assert.doesNotMatch(sent[0].text, /not subscribed/);
	assert.equal(sent[0].text.split("check A").length, 2);
	settle("qa");
	await swarm.post(coordinator, { message: "public note" });
	assert.equal(sent.length, 1);
	await swarm.post(coordinator, { message: "@qa rerun tests" });
	assert.equal(sent.length, 2);
	assert.match(sent[1].text, /public note.*\n.*rerun tests/);
	assert.doesNotMatch(sent[1].text, /check A/);
});

test("peer chains run out of wake credits; only the coordinator can renew them", async () => {
	const { swarm, add, request, sent, settle } = fixture();
	await add("a");
	await add("b");
	settle("b");
	for (let i = 0; i < 4; i++) {
		const [from, to] = i % 2 ? ["b", "a"] : ["a", "b"];
		await request(from, "post_message", { message: `@${to} question ${i}` });
		settle(from);
	}
	await request("a", "post_message", { message: "@b again?" });
	assert.equal(sent.length, 4);
	assert.equal(swarm.board.history.at(-1)?.message, "@b again?");
	await swarm.post(coordinator, { message: "@b new assignment" });
	assert.equal(sent.length, 5);
});

test("direct alerts and report delivery are coalesced, never parsed as new mentions", async () => {
	const { swarm, add, request, settle, notices, sent } = fixture();
	await add("a");
	await request("a", "post_message", { message: "@coordinator missing fixture" });
	settle("a", "@coordinator missing fixture");
	assert.equal(swarm.board.history.length, 1);
	assert.equal(notices.length, 1);
	assert.equal(sent.length, 0);
	await swarm.post(coordinator, { message: "@a try again" });
	settle("a", "@coordinator fixed");
	assert.equal(notices.length, 2);
	assert.equal(sent.length, 1);
	assert.deepEqual(notices[1].targets, []);
});

test("board waits read each changed page once and ignore unrelated state notifications", async t => {
	const { swarm } = fixture();
	const read = t.mock.method(swarm.board, "read");
	const waiting = swarm.wait({ since: 0 });
	assert.equal(read.mock.callCount(), 1);
	await swarm.manage({ action: "title", title: "Changed" });
	assert.equal(read.mock.callCount(), 1);
	await swarm.post(coordinator, { message: "first" });
	await waiting;
	assert.equal(read.mock.callCount(), 2);
	await swarm.wait({ since: 0 });
	assert.equal(read.mock.callCount(), 3);
});

test("wait observes any/all, board cursor and direct alerts without duplicate follow-ups", async () => {
	const { swarm, add, request, settle, notices } = fixture();
	await add("a");
	await add("b");
	const any = swarm.wait({ mode: "any" });
	const all = swarm.wait({ mode: "all" });
	settle("b");
	assert.equal((await any as { reason: string }).reason, "settled");
	await request("a", "post_message", { message: "@coordinator blocker" });
	assert.equal((await all as { reason: string }).reason, "message");
	const since = swarm.board.latest;
	const board = swarm.wait({ since });
	settle("a", "cannot finish");
	assert.equal((await board as { latest: number }).latest, since + 1);
	assert.equal(notices.length, 0);
});

test("timeout and abort detach listeners; user cancellation silences wakes until resumed", async () => {
	const { swarm, add, settle, live, sent, notices } = fixture();
	await add("a");
	const timeout = await swarm.wait({ timeout_ms: 0 }) as { reason: string };
	assert.equal(timeout.reason, "timeout");
	assert.equal(live.get("a")?.state, "working");
	const controller = new AbortController();
	const wait = swarm.wait({}, controller.signal);
	controller.abort();
	await assert.rejects(wait, /abort/i);
	settle("a");
	assert.equal(notices.length, 1);
	swarm.mute();
	assert.deepEqual((await swarm.post(coordinator, { message: "@a idle" })).boardOnly, ["a"]);
	assert.equal(sent.length, 0);
	swarm.resume();
	await swarm.post(coordinator, { message: "@a ready" });
	assert.equal(sent.length, 1);
});

test("model selection requires an unambiguous available model and idle worker", async () => {
	const { swarm, add, settle, live } = fixture();
	const models = ["local/demo", "other/demo"];
	const request = { action: "model", name: "x", model: "other/demo" } as const;
	await add("x");
	await assert.rejects(swarm.manage(request, { models }), /idle/);
	settle("x");
	await assert.rejects(swarm.manage({ ...request, model: "demo" }, { models }), /unambiguous/);
	await swarm.manage(request, { models });
	assert.equal(live.get("x")?.model, "other/demo");
});

test("startup errors and session shutdown release each workspace exactly once and keep warnings", async () => {
	const { swarm, hooks, add, killed, released, warnings } = fixture();
	hooks.start = async id => { if (id === "bad") throw new Error("startup error"); };
	hooks.release = async id => id === "good" ? "retained dirty worktree" : undefined;
	const result = await add("bad");
	assert.match(JSON.stringify(result), /startup error/);
	assert.deepEqual(killed, ["bad"]);
	await add("good");
	await swarm.dispose();
	await swarm.dispose();
	assert.deepEqual(killed, ["bad", "good"]);
	assert.deepEqual(released, ["bad", "good"]);
	assert.deepEqual(warnings, ["retained dirty worktree"]);
	await assert.rejects(add("late"), /closed/);
});

test("abort during workspace creation cannot spawn a late worker or leak the worktree", async () => {
	const { swarm, hooks, started, released } = fixture();
	const controller = new AbortController();
	hooks.open = async () => { controller.abort(); };
	const adding = swarm.manage({ action: "add", name: "dev", brief: "test" }, { signal: controller.signal, launch });
	await assert.rejects(adding, /abort/i);
	assert.deepEqual(started, []);
	assert.deepEqual(released, ["dev"]);
	assert.equal(swarm.status().workers.length, 0);
});
