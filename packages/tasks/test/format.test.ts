import assert from "node:assert/strict";
import { test } from "node:test";
import { taskGetText, taskListText, taskPageText, taskSubsetText } from "../src/format.ts";
import { createTask, emptyState, updateTask, type Task, type TaskState } from "../src/model.ts";

function sample() {
	let state: TaskState = emptyState();
	state = createTask(state, { title: "设计 parser", owner: "Alice", notes: "first line\nsecond line" }).state;
	state = createTask(state, { title: "Build parser", dependencies: ["t1"], owner: "Bob" }).state;
	state = createTask(state, { title: "Independent", owner: "Bob" }).state;
	state = updateTask(state, "t1", { status: "completed" }).state;
	return state;
}

test("task list text shows progress, filters, owners and blockers", () => {
	const state = sample();
	const text = taskListText(state.tasks);
	assert.match(text, /^3 tasks · 1\/3 completed/);
	assert.match(text, /t1 \[completed\] 设计 parser — owner: Alice/);
	assert.match(text, /t2 \[pending\] Build parser — owner: Bob/);
	assert.match(text, /t3 \[pending\] Independent — owner: Bob/);

	const blocked = taskListText(state.tasks, "blocked");
	assert.match(blocked, /No tasks match Blocked filter/);

	const done = taskListText(state.tasks, "completed");
	assert.match(done, /^Showing 1 of 3 tasks \(Completed filter\)/);
	assert.match(done, /t1 \[completed\]/);
	assert.doesNotMatch(done, /t2 \[pending\]|t3 \[pending\]/);

	const none = taskListText(state.tasks, "in_progress");
	assert.match(none, /No tasks match In progress filter/);

	const subset = taskSubsetText(state.tasks, state.tasks.filter(task => task.owner === "Bob"), "owner Bob");
	assert.match(subset, /^Showing 2 of 3 tasks \(owner Bob\)/);
	assert.match(subset, /t2 \[pending\]/);
	assert.match(subset, /t3 \[pending\]/);
});

test("empty and filtered-empty lists explain the next step", () => {
	assert.equal(taskListText([], "all"), "No tasks yet. Use task_create to add one.");
	assert.match(taskSubsetText([], [], "status pending"), /No tasks yet/);
	const state = sample();
	assert.match(taskSubsetText(state.tasks, [], "owner Carol"),
		/No tasks match owner Carol\. Use task_list without filters/);
});

test("task detail text includes dependencies, dependents and notes", () => {
	const state = sample();
	const first = taskGetText(state.tasks[0], state.tasks);
	assert.match(first, /^t1 \[completed\] 设计 parser\nOwner: Alice\nBlocked by: none\nBlocks:\n  t2 \[pending\] Build parser\nNotes:\n  first line\n  second line/);
	const second = taskGetText(state.tasks[1], state.tasks);
	assert.match(second, /Blocked by:\n  t1 \[completed\] 设计 parser/);
	assert.match(second, /Notes: none/);
	const missing = taskGetText(
		{ id: "t4", title: "Orphan", status: "pending", dependencies: ["t9"] } as Task,
		state.tasks,
	);
	assert.match(missing, /t9 \(missing\)/);
});

test("task page text reports ranges, next offsets and empty offsets", () => {
	let state: TaskState = emptyState();
	for (let i = 1; i <= 25; i++) state = createTask(state, { title: `Task ${i}` }).state;
	const first = taskPageText(state.tasks, state.tasks, "", 0, 20);
	assert.match(first, /^Showing 1–20 of 25 matching tasks/);
	assert.match(first, /t1 \[pending\] Task 1/);
	assert.match(first, /t20 \[pending\] Task 20/);
	assert.doesNotMatch(first, /t21 \[pending\]/);
	assert.match(first, /More tasks available: call task_list with offset=20\./);
	assert.match(first, /Use task_get <id> for one task's full details\./);

	const second = taskPageText(state.tasks, state.tasks, "", 20, 20);
	assert.match(second, /^Showing 21–25 of 25 matching tasks/);
	assert.match(second, /t21 \[pending\] Task 21/);
	assert.match(second, /t25 \[pending\] Task 25/);
	assert.doesNotMatch(second, /More tasks available/);
	assert.match(second, /Use offset=0 for the first page\./);

	const filtered = taskPageText(state.tasks, state.tasks.slice(10, 15), "owner Alice", 0, 3);
	assert.match(filtered, /^Showing 1–3 of 5 matching tasks \(owner Alice\)/);
	assert.match(filtered, /offset=3 and the same filters/);

	const beyond = taskPageText(state.tasks, state.tasks.slice(0, 2), "status completed", 5, 20);
	assert.match(beyond, /No tasks at offset 5: 2 matching tasks \(status completed\)/);
	assert.match(beyond, /Use offset=0 for the first page; task_get <id> still reads any task\./);
});
