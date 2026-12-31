import assert from "node:assert/strict";
import test from "node:test";
import { lead, setup, task } from "./fake.ts";

const invoke = "invoke_subagent";
const manage = "manage_subagents";
const send = "send_message";
const define = "define_subagent";

test("quiet completion keeps the result for an explicit wait, without suppressing failures", async () => {
	const { team, pool, replies } = setup({ notifyCompletion: () => false });
	await team.request(invoke, { ...task, count: 2 });
	const [a, b] = pool.starts;
	pool.settle(a.id, "Quiet result");
	pool.settle(b.id, "", "offline");
	assert.deepEqual(replies, ["Worker failed: offline"]);
	assert.match(JSON.stringify(await team.request(manage, { action: "wait" })), /Quiet result/);
	assert.doesNotMatch(JSON.stringify(await team.request(manage, { action: "wait" })), /Quiet result/);
	await team.close();
});

test("launch and warm delivery keep the same identities; an explicit reply replaces the final", async () => {
	const { team, pool, replies } = setup();
	await team.request(invoke, { ...task, count: 2, workspace: "share", fork: true });
	const [a, b] = pool.starts;
	assert.notEqual(a.id, b.id);
	assert.equal(a.kind, "subagent");
	assert.equal(a.fork, "/root.jsonl");
	assert.equal(a.model, "local/m");
	assert.equal(a.thinking, "high");
	assert.equal(a.cwd, `/project/share-${a.id}`);
	assert.equal(a.env?.PI_SUBAGENT_ROLE, "Investigator 1/2");
	assert.match(a.system, /Investigator 1\/2/);
	assert.deepEqual(a.tools.sort(), ["bash", "read", "write", manage, send].sort());
	assert.equal(a.mcp, false);
	assert.deepEqual(await pool.request(a.id, manage, { action: "list_peers" }), {
		peers: [{ id: b.id, state: "working", role: "Investigator 2/2" }],
	});
	await pool.request(a.id, send, { recipient: b.id, message: "Check the appendix" });
	assert.equal(pool.messages[0].id, b.id);
	assert.equal(pool.messages[0].delivery, "steer");
	assert.ok(pool.messages[0].text.includes(a.id));
	await pool.request(a.id, send, { recipient: "parent", message: "Found it" });
	pool.settle(a.id, "Found it again");
	pool.settle(b.id, "Not found");
	pool.settle(b.id, "Not found");
	assert.deepEqual(replies, ["Found it", "Not found"]);
	await team.request(send, { recipient: "@children", message: "Try again" });
	assert.deepEqual(pool.messages.slice(1).map(m => [m.id, m.delivery]), [[a.id, "steer"], [b.id, "steer"]]);
	pool.settle(a.id, "Second answer");
	pool.settle(b.id, "", "offline");
	assert.deepEqual(replies.slice(2), ["Second answer", "Worker failed: offline"]);
	await team.request(send, { recipient: b.id, message: "Retry" });
	assert.equal(pool.messages.at(-1)?.id, b.id);
	assert.equal(pool.starts.length, 2);
	await team.close();
});

test("acceleration is explicit for each top-level launch and is not delegated to descendants", async () => {
	const { team, pool } = setup();
	await assert.rejects(team.request(invoke, { ...task, speed: "invalid" }), /Invalid/);
	const result = await team.request(invoke, { ...task, type_name: lead.name, speed: "fast" });
	assert.match(JSON.stringify(result), /"speed":"fast"/);
	const [parent] = pool.starts;
	assert.equal(parent.speed, "fast");
	await assert.rejects(pool.request(parent.id, invoke, { ...task, speed: "ultrafast" }), /coordinator/);
	await pool.request(parent.id, invoke, task);
	assert.equal(pool.starts[1].speed, undefined);
	await team.request(invoke, { ...task, speed: "ultrafast" });
	assert.equal(pool.starts[2].speed, "ultrafast");
	await team.request(invoke, { ...task, speed: "standard" });
	assert.equal(pool.starts[3].speed, "standard");
	await team.close();
});

test("IPC checks origin, action, schema, direct relationships and inherited grants", async () => {
	const { pool, team, released, warnings } = setup();
	await team.request(invoke, { ...task, type_name: lead.name, workspace: "branch", count: 2 });
	const [a, b] = pool.starts;
	await assert.rejects(pool.request("", invoke, task), /Not delegated/);
	await assert.rejects(pool.request(a.id, "bash", {}), /Not delegated/);
	await assert.rejects(pool.request(a.id, invoke, { ...task, cwd: "/wrong" }), /Invalid/);
	await assert.rejects(pool.request(a.id, send, { recipient: "parent", message: "Hi", from: b.id }), /Invalid/);
	await assert.rejects(pool.request(a.id, manage, { action: "kill", conversation_ids: [b.id] }), /direct child/);
	await assert.rejects(pool.request(a.id, invoke, { ...task, model: "local/other" }), /inherit/);
	await pool.request(a.id, define, { ...lead, name: "expert", enable_write_tools: true, enable_mcp_tools: true });
	const childTask = { ...task, type_name: "expert", fork: true };
	await assert.rejects(pool.request(b.id, invoke, childTask), /Unknown/);
	await pool.request(a.id, invoke, childTask);
	const child = pool.starts[2];
	assert.equal(child.cwd, a.cwd);
	assert.equal(child.fork, `/${a.id}.jsonl`);
	assert.deepEqual(child.tools.sort(), ["read", define, invoke, manage, send].sort());
	assert.equal(child.mcp, false);
	await pool.request(child.id, invoke, childTask);
	const leaf = pool.starts[3];
	assert.deepEqual(leaf.tools.sort(), ["read", manage, send].sort());
	await assert.rejects(pool.request(leaf.id, invoke, task), /Not delegated/);
	await assert.rejects(pool.request(leaf.id, manage, { action: "kill_all" }), /cannot manage/);
	await assert.rejects(pool.request(child.id, send, { recipient: b.id, message: "Hello" }), /No matching/);
	await assert.rejects(team.request(manage, { action: "kill", conversation_ids: [a.id, child.id] }), /direct child/);
	assert.deepEqual(pool.killed, []);
	pool.settle(leaf.id, "Result");
	assert.equal(pool.messages[0].id, child.id);
	assert.equal(pool.messages[0].delivery, "steer");
	assert.match(pool.messages[0].text, /Result/);
	await team.request(manage, { action: "kill", conversation_ids: [a.id] });
	assert.deepEqual(released, [leaf.id, child.id, a.id]);
	assert.deepEqual(warnings, [`Retained ${a.id}`]);
	assert.deepEqual(team.rows().map(r => r.id), [b.id]);
	await assert.rejects(pool.request(a.id, send, { recipient: "parent", message: "Late" }), /Not delegated/);
	await team.request(manage, { action: "kill_all" });
	assert.equal(team.rows().length, 0);
	await team.close();
});

test("wait modes, timeout and cancellation: active waits collect the result only once", async () => {
	const { team, pool, replies } = setup();
	await team.request(invoke, { ...task, count: 2 });
	const [a, b] = pool.starts;
	pool.onWait = async () => pool.settle(b.id, "early");
	const result = await team.request(manage, { action: "wait", wait_mode: "any", timeout_ms: 50 });
	assert.deepEqual(result, { timedOut: false, workers: [
		{ id: a.id, state: "working", result: undefined }, { id: b.id, state: "idle", result: "early" },
	] });
	assert.deepEqual(pool.waits[0], { mode: "any", timeoutMs: 50, signal: undefined });
	assert.deepEqual(replies, []);
	pool.onWait = undefined;
	const timeout = await team.request(manage, { action: "wait", timeout_ms: 0, conversation_ids: [a.id] });
	assert.deepEqual(timeout, { timedOut: true, workers: [{ id: a.id, state: "working", result: undefined }] });
	const cancel = new AbortController();
	pool.onWait = async () => cancel.abort();
	await assert.rejects(team.request(manage, { action: "wait" }, cancel.signal), /abort/i);
	assert.equal(pool.waits.at(-1)?.signal, cancel.signal);
	pool.settle(a.id, "late");
	assert.deepEqual(replies, ["late"]);
	await team.close();
});

test("invalid requests never start work; concurrent batches reserve capacity synchronously", async () => {
	const { team, pool } = setup();
	for (const bad of [{ count: 11 }, { count: 0 }, { count: 1.5 }, { count: "3" }, { workspace: "other" }, { role: "  " }, { prompt: "" }]) {
		await assert.rejects(team.request(invoke, { ...task, ...bad }), /Invalid/);
	}
	await assert.rejects(team.request(manage, { action: "kill" }), /Specify/);
	await assert.rejects(team.request(manage, { action: "kill_all", conversation_ids: ["wrong"] }), /selected/);
	await assert.rejects(team.request(manage, { action: "other" }), /Invalid/);
	await assert.rejects(team.request(send, { recipient: "parent", message: "Hello" }), /no parent/);
	await assert.rejects(team.request(define, { ...lead, name: "self" }), /exists/);
	await assert.rejects(team.request(invoke, task, AbortSignal.abort()), /abort/i);
	assert.equal(pool.starts.length, 0);
	const batch = team.request(invoke, { ...task, count: 10 });
	await assert.rejects(team.request(invoke, { ...task, count: 7 }), /limit/);
	await batch;
	assert.equal(pool.starts.length, 10);
	assert.equal(team.rows().length, 10);
	await team.close();
});

test("failed batches roll back every workspace and suppress stale notifications", async () => {
	const { team, pool, released, replies } = setup();
	pool.failStart = 2;
	await assert.rejects(team.request(invoke, { ...task, count: 3 }), /Startup rejected/);
	assert.equal(new Set(released).size, 3);
	assert.equal(pool.workers.size, 0);
	assert.equal(team.rows().length, 0);
	const { id, cwd } = pool.starts[0];
	pool.options.onSettled?.({ id, cwd, state: "idle", events: [], text: "too late" });
	assert.deepEqual(replies, []);
	await Promise.all([team.close(), team.close()]);
	await assert.rejects(team.request(invoke, task), /abort/i);
	assert.equal(pool.closed, 1);
});

test("a batch holds fast replies until commit so rollback announces nothing", async () => {
	const { team, pool, released, replies } = setup();
	const start = pool.start.bind(pool);
	let calls = 0;
	pool.start = async options => {
		calls++;
		await start(options);
		if (calls === 1) pool.settle(options.id, "early answer");
	};
	pool.failStart = 2;
	await assert.rejects(team.request(invoke, { ...task, count: 2 }), /Startup rejected/);
	assert.deepEqual(replies, []);
	assert.equal(pool.starts.length, 2);
	assert.deepEqual(new Set(released), new Set(pool.starts.map(worker => worker.id)));
	assert.equal(team.rows().length, 0);
	await team.close();

	const committed = setup();
	const committedStart = committed.pool.start.bind(committed.pool);
	committed.pool.start = async options => {
		await committedStart(options);
		committed.pool.settle(options.id, "quick answer");
	};
	const result = await committed.team.request(invoke, task) as { started: unknown[] };
	assert.equal(result.started.length, 1);
	assert.deepEqual(committed.replies, ["quick answer"]);
	await committed.team.close();
});

test("shutdown and cancellation during workspace preparation release late resources without spawning", async () => {
	let resolve!: () => void;
	const pending = new Promise<void>(done => { resolve = done; });
	let releases = 0;
	const { team, pool } = setup({ workspace: async cwd => {
		await pending;
		return { cwd, async release() { releases++; return undefined; } };
	} });
	const controller = new AbortController();
	const launch = team.request(invoke, task, controller.signal);
	controller.abort();
	const closing = team.close();
	resolve();
	await assert.rejects(launch, /abort/i);
	await closing;
	assert.equal(pool.starts.length, 0);
	assert.equal(releases, 1);
	assert.equal(pool.closed, 1);
});
