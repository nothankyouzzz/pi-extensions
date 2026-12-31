import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	ENTRY_TYPE, emptyState, filterTasks, isFilter, isStatus, parseEntry, parseFilter, progress,
	restoreState, taskView, writeTasks, type Task, type TaskEntry, type Patch,
} from "../src/model.ts";

function entry(data: unknown): SessionEntry {
	return { type: "custom", id: "x", parentId: null, timestamp: "", customType: ENTRY_TYPE, data } as SessionEntry;
}

test("indexed replay keeps creation order and archive boundaries through reopen and removal", () => {
	const records = Array.from({ length: 2000 }, (_, i) => entry({ version: 1, action: "create", task: {
		id: `t${i + 1}`, title: "item", status: "pending", dependencies: [],
	} }));
	const change = (id: string, status: string) => entry({ version: 1, action: "update", task: { id, title: "item", status, dependencies: [] } });
	const state = restoreState([...records, change("t2000", "completed"), change("t1", "completed"),
		entry({ version: 1, action: "archive" }), change("t1", "pending"), entry({ version: 1, action: "remove", id: "t2" }),
		change("t1", "completed"), entry({ version: 1, action: "archive" })]);
	assert.equal(state.nextId, 2001);
	assert.deepEqual(state.tasks.slice(0, 2).map(t => t.id), ["t1", "t3"]);
	assert.deepEqual([...state.archived], [["t2000", 1], ["t1", 2]]);
});

test("v1 duplicate names are disambiguated deterministically and closed blockers are satisfied", () => {
	const old = (id: string, title: string, dependencies: string[] = []) => entry({ version: 1, action: "create",
		task: { id, title, status: id === "t1" ? "completed" : "pending", dependencies } });
	const history = [old("t1", "A"), old("t2", "A", ["t1"]), old("t3", "A")];
	const legacy = restoreState(history);
	assert.deepEqual(taskView(legacy).map(t => t.title), ["A", "A (2)"]);
	const edit = writeTasks(legacy, { update: [{ name: "A", status: "in_progress" }] });
	assert.deepEqual(restoreState([...history, entry(edit.entry)]), edit.state);
	assert.equal(restoreState([old("t1", "A")]).archived.size, 1);
});

test("forward references, renames, owner and notes round trip in one record per patch", () => {
	const history: SessionEntry[] = [];
	let state = emptyState();
	function write(input: Patch) {
		const change = writeTasks(state, input);
		assert.equal(change.entry?.version, 2);
		history.push(entry(change.entry));
		state = change.state;
		assert.deepEqual(restoreState(history), state);
	}
	write({ add: [
		{ name: "Test", owner: " Alice ", dependencies: ["Build", "Build"], notes: "line one\r\n line two" },
		{ name: "Build" }, { name: "Optional" },
	] });
	assert.deepEqual(state.tasks[0], { id: "t1", title: "Test", dependencies: ["t2"], owner: "Alice", notes: "line one\nline two", status: "pending" });
	assert.deepEqual(filterTasks(state.tasks, "blocked"), [state.tasks[0]]);
	write({ update: [{ name: "Test", status: "in_progress", owner: "", notes: "" },
		{ name: "Build", rename: "Build API", status: "completed" }],
		remove: ["Optional"], add: [{ name: "Docs", dependencies: ["Build API"] }] });
	assert.equal(state.tasks[0].owner, undefined);
	assert.equal(state.tasks[0].notes, undefined);
	assert.deepEqual(state.tasks.map(t => t.dependencies), [["t2"], [], ["t2"]]);
	assert.deepEqual(progress(state.tasks), { total: 3, completed: 1, inProgress: 1, pending: 1, blocked: 0 });
	assert.equal(writeTasks(state, { update: [{ name: "Docs", status: "pending" }] }).state, state);
	write({ update: [{ name: "Test", dependencies: [] }, { name: "Docs", dependencies: [] }], remove: ["Build API"] });
	write({ update: [{ name: "Test", status: "completed" }, { name: "Docs", status: "completed" }] });
	assert.equal(taskView(state).length, 0);
	write({ add: [{ name: "Docs" }] });
	assert.equal(taskView(state)[0].id, "t5");
	write({ remove: ["Docs"] });
	assert.equal(taskView(state).length, 0);
});

test("reject the entire final graph on invalid input, cycles, duplicate targets or blocked work", () => {
	const state = writeTasks(emptyState(), { add: [{ name: "A" }, { name: "B", dependencies: ["A"] }] }).state;
	const original = structuredClone(state);
	for (const [patch, message] of [
		[{}, /Provide/], [{ add: [{ name: "  " }] }, /blank/], [{ add: [{ name: "x".repeat(201) }] }, /at most/],
		[{ add: [{ name: "C", owner: "x".repeat(81) }] }, /at most/], [{ add: [{ name: "C", notes: "x".repeat(4001) }] }, /at most/],
		[{ add: [{ name: " A " }] }, /Duplicate/], [{ update: [{ name: "B", rename: "A" }] }, /Duplicate/],
		[{ remove: ["A"] }, /dependency/], [{ remove: ["a"] }, /Unknown/],
		[{ update: [{ name: "A", status: "completed" }], remove: ["A"] }, /Conflicting/],
		[{ update: [{ name: "B" }] }, /No changes/], [{ update: [{ name: "B", status: "in_progress" }] }, /blocked/],
		[{ update: [{ name: "B", status: "completed" }] }, /blocked/],
		[{ update: [{ name: "A", dependencies: ["A"] }] }, /itself/],
		[{ update: [{ name: "A", dependencies: ["C"] }] }, /Unknown dependency/],
		[{ add: [{ name: "C", dependencies: ["B"] }], update: [{ name: "A", dependencies: ["C"] }] }, /cycle/],
	] as [Patch, RegExp][]) {
		assert.throws(() => writeTasks(state, patch), message);
		assert.deepEqual(state, original);
	}
	const active = writeTasks(state, { update: [{ name: "A", status: "completed" }, { name: "B", status: "in_progress" }] }).state;
	assert.throws(() => writeTasks(active, { update: [{ name: "A", status: "pending" }] }), /blocked/);
});

test("only the final state closes a batch; malformed patches are skipped in full", () => {
	const first = writeTasks(emptyState(), { add: [{ name: "One" }] });
	const second = writeTasks(first.state, { update: [{ name: "One", status: "completed" }], add: [{ name: "Two" }] });
	assert.equal(second.state.batch, 1);
	assert.equal(taskView(second.state).length, 2);
	const bad = { ...second.entry, add: [{ ...second.entry!.add[0], dependencies: ["t8"] }] };
	assert.deepEqual(restoreState([entry(first.entry), entry(bad)]), first.state);
	const last = writeTasks(second.state, { remove: ["Two"] });
	assert.equal(last.closed, 1);
	assert.deepEqual(restoreState([first, second, last].map(m => entry(m.entry))), last.state);
});

test("live and replayed plans agree at every boundary, including swaps and reused names", () => {
	let state = emptyState();
	const log: SessionEntry[] = [];
	function write(patch: Patch) {
		const change = writeTasks(state, patch);
		if (change.entry) log.push(entry(structuredClone(change.entry)));
		state = change.state;
		assert.deepEqual(restoreState(log), state);
	}
	for (let i = 0; i < 12; i++) {
		write({ add: [{ name: "B", dependencies: ["A"] }, { name: "A" }] });
		write({ update: [{ name: "A", rename: "B", status: "completed" }, { name: "B", rename: "A", status: "in_progress" }] });
		write({ update: [{ name: "A", status: "completed", dependencies: [] }],
			remove: ["B"], add: [{ name: "B", dependencies: ["A"] }] });
		write({ update: [{ name: "B", status: "completed" }] });
		write({ add: [{ name: "A" }] });
		write({ remove: ["A"] });
	}
	assert.equal(state.nextId, 49);
	assert.equal(state.batch, 25);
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
