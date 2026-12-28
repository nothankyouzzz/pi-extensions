import assert from "node:assert/strict";
import test from "node:test";
import { AttentionNotifier, noticeFor } from "../src/notifier.ts";
import { ActivityStore } from "../src/store.ts";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("activity store dedupes source/id, orders by latest update, bounds history and removes entries", () => {
	const store = new ActivityStore(3);
	const first = { source: "tasks", id: "a", label: "First", state: "running" as const };
	assert.equal(store.record(first).changed, true);
	assert.equal(store.record(first).changed, false);
	store.record({ source: "jobs", id: "b", label: "Job", state: "waiting" });
	assert.deepEqual(store.list().map(entry => `${entry.source}/${entry.id}`), ["jobs/b", "tasks/a"]);

	// An update moves the entry to newest without creating a duplicate.
	store.record({ source: "tasks", id: "a", label: "First updated", state: "done" });
	assert.deepEqual(store.list().map(entry => `${entry.source}/${entry.id}:${entry.state}`), ["tasks/a:done", "jobs/b:waiting"]);
	assert.equal(store.size, 2);

	// Exact duplicates do not reorder.
	store.record({ source: "tasks", id: "a", label: "First updated", state: "done" });
	assert.deepEqual(store.list().map(entry => entry.id), ["a", "b"]);

	store.record({ source: "goal", id: "c", label: "Goal", state: "running" });
	store.record({ source: "plan", id: "d", label: "Plan", state: "waiting" });
	assert.equal(store.size, 3);
	assert.deepEqual(store.list().map(entry => entry.id), ["d", "c", "a"]);
	assert.ok(!store.list().some(entry => entry.id === "b"));
	assert.deepEqual(store.sources(), ["goal", "plan", "tasks"]);

	const copy = store.list("goal")[0];
	copy.label = "Mutated";
	assert.equal(store.list("goal")[0].label, "Goal");

	assert.equal(store.record({ source: "unknown", id: "x", label: "x", state: "removed" }).changed, false);
	assert.equal(store.record({ source: "tasks", id: "a", label: "", state: "removed" }).changed, true);
	assert.ok(!store.list().some(entry => entry.id === "a"));
	let changes = 0;
	const unsubscribe = store.subscribe(() => { changes++; });
	store.record({ source: "plan", id: "d", label: "Plan", state: "done" });
	assert.equal(changes, 1);
	assert.equal(store.clear(), true);
	assert.equal(store.clear(), false);
	assert.equal(changes, 2);
	unsubscribe();
	store.record({ source: "goal", id: "e", label: "E", state: "running" });
	assert.equal(changes, 2);
	assert.throws(() => new ActivityStore(0), RangeError);
});

test("attention notices coalesce, cancel resolved items, omit details and cap long lists", async () => {
	const notices: { text: string; level: string }[] = [];
	let sounds = 0;
	const notifier = new AttentionNotifier({
		delayMs: 8,
		notify: (text, level) => { notices.push({ text, level }); return true; },
		sound: () => { sounds++; },
	});
	notifier.observe(undefined, { source: "jobs", id: "j1", label: "Build", state: "running" });
	notifier.observe(undefined, { source: "tasks", id: "t1", label: "决定", state: "waiting" });
	notifier.observe(undefined, { source: "jobs", id: "j2", label: "Deploy", state: "failed", detail: "rm -rf /secret" });
	notifier.observe(undefined, { source: "goal", id: "g1", label: "Verify", state: "waiting" });
	notifier.observe(undefined, { source: "swarm", id: "w1", label: "检查 中文", state: "failed" });
	// Resolved before the window ends: no toast for t1.
	notifier.observe({ source: "tasks", id: "t1", label: "决定", state: "waiting" }, { source: "tasks", id: "t1", label: "决定", state: "done" });
	assert.equal(notices.length, 0);
	await delay(25);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "error");
	assert.equal(sounds, 1);
	assert.match(notices[0].text, /^3 activities need attention:/);
	assert.match(notices[0].text, /jobs: Deploy failed/);
	assert.match(notices[0].text, /检查 中文/);
	assert.doesNotMatch(notices[0].text, /tasks: 决定/);
	assert.doesNotMatch(notices[0].text, /rm -rf|\/secret/);

	// A repeated attention state does not notify again; a transition to waiting upgrades to warning.
	notifier.observe(undefined, { source: "tasks", id: "t2", label: "Review", state: "waiting" });
	notifier.observe(
		{ source: "tasks", id: "t2", label: "Review", state: "waiting" },
		{ source: "tasks", id: "t2", label: "Review", state: "waiting" },
	);
	await delay(25);
	assert.equal(notices.length, 2);
	assert.deepEqual(notices[1], { text: "tasks: Review needs action", level: "warning" });

	notifier.observe({ source: "tasks", id: "t2", label: "Review", state: "waiting" }, { source: "tasks", id: "t2", label: "Review", state: "failed" });
	await delay(25);
	assert.equal(notices.length, 3);
	assert.deepEqual(notices[2], { text: "tasks: Review failed", level: "error" });

	// A resolved prompt cancels its pending notice, and reset clears the timer without sending.
	notifier.observe(undefined, { source: "ui", id: "prompt", label: "Waiting for user", state: "waiting" });
	notifier.observe({ source: "ui", id: "prompt", label: "Waiting for user", state: "waiting" }, undefined);
	await delay(20);
	assert.equal(notices.length, 3);
	notifier.observe(undefined, { source: "ui", id: "prompt", label: "Waiting for user", state: "waiting" });
	notifier.reset();
	await delay(20);
	assert.equal(notices.length, 3);

	// No sound if there is no visible recipient.
	const hidden: string[] = [];
	let hiddenSound = 0;
	const silent = new AttentionNotifier({
		delayMs: 1,
		notify: () => { hidden.push("no"); return false; },
		sound: () => { hiddenSound++; },
	});
	silent.observe(undefined, { source: "jobs", id: "x", label: "X", state: "failed" });
	await delay(12);
	assert.equal(hiddenSound, 0);
	assert.equal(noticeFor([]), undefined);
});
