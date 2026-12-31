import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, writeTasks } from "../src/model.ts";
import { taskAccess } from "../src/sharing.ts";

test("named grants follow a rename, never a new task with the same name", () => {
	let state = writeTasks(emptyState(), { add: [
		{ name: "Test", notes: "private" }, { name: "Review", dependencies: ["Test"] }, { name: "Hidden" },
	] }).state;
	const access = taskAccess(() => state, change => { state = change.state; });
	const worker = access.share!(["Test", "Review"]);
	assert.doesNotMatch(JSON.stringify(worker("a", "list")), /private|Hidden|\bt[123]\b/);
	assert.throws(() => worker("a", "claim", "Hidden"), /not shared/);
	assert.throws(() => worker("a", "claim", "Review"), /blocked/);
	worker("a", "claim", "Test");
	assert.throws(() => worker("b", "claim", "Test"), /another owner/);
	assert.throws(() => worker("b", "complete", "Test"), /another owner/);
	state = writeTasks(state, { update: [{ name: "Test", rename: "Verify" }], add: [{ name: "Test" }] }).state;
	assert.throws(() => worker("a", "complete", "Test"), /not shared/);
	assert.deepEqual(worker("a", "complete", "Verify"), { name: "Verify", owner: "@a", status: "completed" });
	worker("b", "claim", "Review");
	assert.equal(state.tasks[1].owner, "@b");
	state = writeTasks(state, { remove: ["Review"], add: [{ name: "Review" }] }).state;
	assert.throws(() => worker("b", "claim", "Review"), /not shared/);
	state = writeTasks(state, { remove: ["Test", "Review", "Hidden"] }).state;
	assert.deepEqual(worker("a", "list"), []);
	state = writeTasks(state, { add: [{ name: "Verify" }] }).state;
	assert.throws(() => worker("a", "claim", "Verify"), /not shared/);
});
