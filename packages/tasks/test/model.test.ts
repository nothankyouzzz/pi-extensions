import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	ENTRY_TYPE, createTask, emptyState, filterTasks, findCycle, getTask, isFilter, isStatus, parseEntry,
	parseFilter, progress, restoreState, taskDetails, updateTask, type Task, type TaskEntry, type TaskState,
} from "../src/model.ts";

function entry(data: unknown): SessionEntry {
	return { type: "custom", id: "x", parentId: null, timestamp: "", customType: ENTRY_TYPE, data } as SessionEntry;
}

function create(state: TaskState, input: Parameters<typeof createTask>[1]): TaskState {
	return createTask(state, input).state;
}

function advance(state: TaskState, id: string, patch: Parameters<typeof updateTask>[2]): TaskState {
	return updateTask(state, id, patch).state;
}

test("manual-only batches preserve the original choice on replay", () => {
	const first = createTask({ ...emptyState(), autoArchive: false }, { title: "Keep it", status: "completed" });
	assert.equal(first.state.archived.size, 0);
	assert.equal(restoreState([entry(first.entry)]).archived.size, 0);
	const after = restoreState([entry(first.entry), entry({ version: 1, action: "archive" })]);
	assert.equal(after.archived.get("t1"), 1);
});

test("create normalizes text, assigns stable IDs and records a create entry", () => {
	const first = createTask(emptyState(), {
		title: "  Build\n parser  ",
		owner: " Alice ",
		notes: "line one\r\n  line two  ",
	});
	assert.equal(first.task.id, "t1");
	assert.deepEqual(first.task, {
		id: "t1", title: "Build parser", status: "pending", owner: "Alice",
		dependencies: [], notes: "line one\nline two",
	});
	assert.equal(first.state.nextId, 2);
	assert.deepEqual(first.entry, { version: 1, action: "create", task: first.task });
	assert.equal(first.changed, true);

	const second = createTask(first.state, { title: "Docs" });
	assert.equal(second.task.id, "t2");
	assert.deepEqual(second.task, { id: "t2", title: "Docs", status: "pending", dependencies: [] });
	assert.equal(second.state.tasks.length, 2);

	const safe = createTask(emptyState(), { title: "\x1b[31mRed\x1b[0m\x07 task", owner: "Bob\x1b[2J" });
	assert.equal(safe.task.title, "Red task");
	assert.equal(safe.task.owner, "Bob");
	assert.doesNotMatch(JSON.stringify(safe.entry), /\x1b/);
});

test("create rejects bad fields and unknown dependencies without changing state", () => {
	const state = create(emptyState(), { title: "Base" });
	assert.throws(() => createTask(state, { title: "   " }), /title must not be blank/);
	assert.throws(() => createTask(state, { title: "x".repeat(201) }), /at most 200/);
	assert.throws(() => createTask(state, { title: "Long", owner: "o".repeat(81) }), /at most 80/);
	assert.throws(() => createTask(state, { title: "Long", notes: "n".repeat(4001) }), /at most 4000/);
	assert.throws(() => createTask(state, { title: "Bad", dependencies: ["t9"] }), /Unknown dependency t9/);
	assert.throws(() => createTask(state, { title: "Bad", status: "done" as never }), /Invalid status/);
	assert.equal(state.tasks.length, 1);
	assert.equal(state.nextId, 2);
});

test("dependencies deduplicate, validate self-references and reject real cycles", () => {
	let state = create(emptyState(), { title: "One" });
	state = create(state, { title: "Two", dependencies: ["t1", "t1"] });
	assert.deepEqual(state.tasks[1].dependencies, ["t1"]);
	state = create(state, { title: "Three", dependencies: ["t2"] });

	assert.throws(() => updateTask(state, "t1", { dependencies: ["t1"] }), /cannot depend on itself/);
	assert.throws(() => updateTask(state, "t1", { dependencies: ["t9"] }), /Unknown dependency t9/);
	assert.throws(() => updateTask(state, "t1", { dependencies: ["t3"] }),
		/Dependency cycle: t1 depends on t3, t3 depends on t2, t2 depends on t1/);
	assert.deepEqual(findCycle(state.tasks, "t1"), undefined);
	const cyclic = [
		{ id: "t1", title: "One", status: "pending" as const, dependencies: ["t2"] },
		{ id: "t2", title: "Two", status: "pending" as const, dependencies: ["t1"] },
	];
	assert.deepEqual(findCycle(cyclic, "t1"), ["t1", "t2", "t1"]);
	assert.equal(state.tasks[0].dependencies.length, 0, "failed update leaves state untouched");
});

test("blocked work cannot start or complete until its blockers are completed", () => {
	let state = create(emptyState(), { title: "Design" });
	state = create(state, { title: "Build", dependencies: ["t1"] });

	assert.throws(() => updateTask(state, "t2", { status: "in_progress" }),
		/Cannot start t2: blocked by t1 \(pending\)\. Complete the blocker first\./);
	assert.throws(() => updateTask(state, "t2", { status: "completed" }),
		/Cannot complete t2: blocked by t1 \(pending\)/);
	assert.throws(() => createTask(state, { title: "Blocked", dependencies: ["t1"], status: "in_progress" }),
		/Cannot start t3: blocked by t1 \(pending\)/);
	assert.equal(state.tasks[1].status, "pending");

	state = advance(state, "t1", { status: "completed" });
	assert.equal(state.tasks[1].status, "pending", "completing a blocker does not start dependents");
	assert.equal(taskDetails(state.tasks[1], state.tasks).blocked, false);
	state = advance(state, "t2", { status: "in_progress" });
	state = advance(state, "t2", { status: "completed" });
	assert.equal(state.tasks[1].status, "completed");
});

test("reopening a blocker is refused while work depends on it", () => {
	let state = create(emptyState(), { title: "One" });
	state = create(state, { title: "Two", dependencies: ["t1"] });
	state = advance(state, "t1", { status: "completed" });
	state = advance(state, "t2", { status: "completed" });
	assert.throws(() => updateTask(state, "t1", { status: "pending" }),
		/Cannot move t1 to pending: t2 \(completed\) depends on it\./);
	assert.throws(() => updateTask(state, "t1", { status: "in_progress" }),
		/Cannot move t1 to in_progress: t2 \(completed\) depends on it\./);

	let pending = create(emptyState(), { title: "One" });
	pending = create(pending, { title: "Two", dependencies: ["t1"] });
	pending = advance(pending, "t1", { status: "completed" });
	pending = advance(pending, "t1", { status: "pending" });
	assert.equal(pending.tasks[0].status, "pending");
	assert.equal(taskDetails(pending.tasks[1], pending.tasks).blocked, true);
	assert.throws(() => updateTask(pending, "t2", { status: "in_progress" }), /blocked by t1 \(pending\)/);
});

test("update handles ownership, notes, dependency clearing and no-op writes", () => {
	let state = create(emptyState(), { title: "One", owner: "Alice", notes: "private" });
	state = create(state, { title: "Two" });
	state = advance(state, "t2", { dependencies: ["t1"], owner: "Bob" });

	const clear = updateTask(state, "t2", { owner: "", notes: "", dependencies: [] });
	assert.equal(clear.changed, true);
	assert.equal(clear.task.owner, undefined);
	assert.equal(clear.task.notes, undefined);
	assert.deepEqual(clear.task.dependencies, []);
	assert.equal("owner" in clear.task, false);
	assert.equal("notes" in clear.task, false);

	const unchanged = updateTask(state, "t2", { title: "Two", status: "pending" });
	assert.equal(unchanged.changed, false);
	assert.equal(unchanged.entry, undefined);
	assert.equal(unchanged.state, state);

	assert.throws(() => updateTask(state, "t9", { title: "Missing" }), /Task t9 was not found/);
	assert.throws(() => updateTask(state, "t1", {}), /Nothing to update/);
	assert.throws(() => updateTask(state, "t1", { status: "done" as never }), /Invalid status/);
	assert.throws(() => getTask(state, "t9"), /Task t9 was not found/);
	assert.equal(getTask(state, "t1").title, "One");
});

test("filters, progress, blockers and details describe the dependency graph", () => {
	let state = create(emptyState(), { title: "Done" });
	state = create(state, { title: "Active", dependencies: ["t1"] });
	state = create(state, { title: "Waiting", dependencies: ["t2"] });
	state = create(state, { title: "Ready" });
	state = advance(state, "t1", { status: "completed" });
	state = advance(state, "t2", { status: "in_progress" });

	assert.deepEqual(progress(state.tasks), { total: 4, completed: 1, inProgress: 1, pending: 2, blocked: 1 });
	assert.deepEqual(filterTasks(state.tasks, "all").map(t => t.id), ["t1", "t2", "t3", "t4"]);
	assert.deepEqual(filterTasks(state.tasks, "pending").map(t => t.id), ["t3", "t4"]);
	assert.deepEqual(filterTasks(state.tasks, "in_progress").map(t => t.id), ["t2"]);
	assert.deepEqual(filterTasks(state.tasks, "completed").map(t => t.id), ["t1"]);
	assert.deepEqual(filterTasks(state.tasks, "blocked").map(t => t.id), ["t3"]);

	const active = taskDetails(state.tasks[1], state.tasks);
	assert.deepEqual(active.blockedBy, []);
	assert.deepEqual(active.dependents, ["t3"]);
	assert.equal(active.blocked, false);
	const waiting = taskDetails(state.tasks[2], state.tasks);
	assert.deepEqual(waiting.blockedBy, ["t2"]);
	assert.equal(waiting.blocked, true);
	const ready = taskDetails(state.tasks[3], state.tasks);
	assert.equal(ready.blocked, false);
});

test("restore replays only task entries from the supplied branch, including around compaction", () => {
	const one: Task = { id: "t1", title: "One", status: "completed", dependencies: [] };
	const two: Task = { id: "t2", title: "Two", status: "pending", owner: "Bob", dependencies: ["t1"] };
	const three: Task = { id: "t3", title: "Three", status: "pending", dependencies: [] };
	const operations: TaskEntry[] = [
		{ version: 1, action: "create", task: one },
		{ version: 1, action: "create", task: two },
		{ version: 1, action: "update", task: { ...two, status: "in_progress", notes: "moved" } },
		{ version: 1, action: "remove", id: "t2" },
		{ version: 1, action: "create", task: three },
	];
	const branch: SessionEntry[] = [
		entry(operations[0]),
		{ type: "message", id: "m1", parentId: "x", timestamp: "", message: { role: "user", content: "hi", timestamp: 1 } } as SessionEntry,
		{ type: "compaction", id: "c1", parentId: "m1", timestamp: "", summary: "summary", firstKeptEntryId: "m1", tokensBefore: 10 } as SessionEntry,
		entry(operations[1]),
		{ type: "custom", id: "o", parentId: "c1", timestamp: "", customType: "other", data: operations[2] } as SessionEntry,
		entry({ version: 2, action: "create", task: one }),
		entry({ version: 1, action: "update", task: { ...two, status: "broken" } }),
		entry(operations[2]),
		entry({ version: 1, action: "create", task: { ...one, dependencies: "nope" } }),
		entry(operations[3]),
		entry(operations[4]),
		entry(operations[0]),
	];
	const restored = restoreState(branch);
	assert.deepEqual(restored.tasks, [one, three]);
	assert.equal(restored.nextId, 4, "removed IDs are not reused");

	const inactive = restoreState(branch.slice(0, 3));
	assert.deepEqual(inactive.tasks, [one]);
	assert.equal(inactive.nextId, 2);

	assert.equal(parseEntry(null), undefined);
	assert.equal(parseEntry({ version: 1, action: "remove", id: "^bad" }), undefined);
	assert.equal(isStatus("pending"), true);
	assert.equal(isStatus("done"), false);
	assert.equal(isFilter("blocked"), true);
	assert.equal(isFilter("ready"), false);
	assert.equal(parseFilter(""), "all");
	assert.equal(parseFilter("in-progress"), "in_progress");
	assert.equal(parseFilter("DONE"), "completed");
	assert.equal(parseFilter("bogus"), undefined);
});
