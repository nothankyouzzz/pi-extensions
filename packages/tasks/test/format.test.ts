import assert from "node:assert/strict";
import { test } from "node:test";
import { report, taskListText } from "../src/format.ts";
import { emptyState, writeTasks } from "../src/model.ts";

test("the checklist is compact, details use names and notes stay out of list responses", () => {
	const { state } = writeTasks(emptyState(), { add: [
		{ name: "Design", owner: "Alice", notes: "Notes" }, { name: "Build", dependencies: ["Design"] },
	] });
	assert.match(taskListText(state.tasks, "blocked"), /○ Build · blocked/);
	assert.doesNotMatch(taskListText(state.tasks, "blocked"), /Design/);
	assert.match(taskListText(state.tasks, "pending"), /Design · Alice/);
	assert.match(taskListText(state.tasks, "completed"), /No matching/);
	assert.doesNotMatch(JSON.stringify(report(state)), /Notes|\bt[12]\b/);
	const detail = report(state, "Design").details.tasks[0];
	assert.deepEqual(detail.dependents, ["Build"]);
	assert.equal(detail.notes, "Notes");
	assert.deepEqual(report(state, "Build").details.tasks[0].dependencies, ["Design"]);
	assert.throws(() => report(state, "design"), /Unknown/);
});

test("bounded pages and direct lookup for tasks beyond the first page", () => {
	const add = Array.from({ length: 60 }, (_, i) => ({ name: "item " + i, notes: "x".repeat(4000) }));
	const { state } = writeTasks(emptyState(), { add });
	const first = report(state);
	assert.equal(first.details.tasks.length, 50);
	assert.equal(first.details.nextOffset, 50);
	assert.match(first.content[0].text, /offset=50/);
	assert.ok(JSON.stringify(first).length < 10000);
	assert.equal(report(state, undefined, 50).details.tasks.length, 10);
	assert.equal(report(state, undefined, 60).details.tasks.length, 0);
	assert.equal(report(state, "item 59").details.tasks[0].notes?.length, 4000);
});
