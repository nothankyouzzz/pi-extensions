import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ENTRY_TYPE, createTask, emptyState, restoreState, type TaskEntry } from "../src/model.ts";
import { taskAccess } from "../src/sharing.ts";

test("worker claims are scoped, exclusive, dependency-aware and omit notes", () => {
	const a = createTask(emptyState(), { title: "Test", notes: "private" });
	const b = createTask(a.state, { title: "Review", dependencies: [a.task.id] });
	let state = b.state;
	const call = taskAccess(() => state, change => { state = change.state; });
	const ids = [a.task.id, b.task.id];
	assert.doesNotMatch(JSON.stringify(call("a", ids, "list")), /private/);
	assert.throws(() => call("a", [ids[1]], "claim", ids[0]), /not shared/);
	assert.throws(() => call("a", ids, "claim", ids[1]), /blocked/);
	call("a", ids, "claim", ids[0]);
	assert.throws(() => call("b", ids, "claim", ids[0]), /another owner/);
	assert.throws(() => call("b", ids, "complete", ids[0]), /another owner/);
	call("a", ids, "complete", ids[0]);
	call("b", ids, "claim", ids[1]);
	assert.equal(state.tasks[1].owner, "@b");
});

test("shared task listing keeps completed tasks unblocked after a dependency is removed", () => {
	const operations: TaskEntry[] = [
		{ version: 1, action: "create", task: { id: "t1", title: "Base", status: "pending", dependencies: [] } },
		{ version: 1, action: "create", task: { id: "t2", title: "Done", status: "pending", dependencies: ["t1"] } },
		{ version: 1, action: "update", task: { id: "t1", title: "Base", status: "completed", dependencies: [] } },
		{ version: 1, action: "update", task: { id: "t2", title: "Done", status: "completed", dependencies: ["t1"] } },
		{ version: 1, action: "remove", id: "t1" },
	];
	const branch = operations.map((data, index): SessionEntry => ({
		type: "custom", id: "e" + index, parentId: null, timestamp: "", customType: ENTRY_TYPE, data,
	}));
	const state = restoreState(branch);
	assert.deepEqual(state.tasks.map(task => task.id), ["t2"]);
	const call = taskAccess(() => state, () => {});
	const [listed] = call("w", ["t2"], "list") as { status: string; blocked: boolean }[];
	assert.equal(listed.status, "completed");
	assert.equal(listed.blocked, false);
});
