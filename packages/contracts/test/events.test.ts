import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { findActivityPanel, offerActivityPanel, publishActivity, watchActivity, type Activity } from "../dist/activity.js";
import { offerHistory, openHistory } from "../dist/history.js";
import { offerSelection, selectionPicker } from "../dist/selection.js";
import { offerCheckRunner, checkRunner, offerJobPermission, jobPermission } from "../dist/checks.js";
import { askSideQuestion, offerSideEditor } from "../dist/side.js";
import { offerTasks, sharedTasks } from "../dist/tasks.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

function host() {
	const bus = new EventEmitter();
	return { events: {
		emit(name: string, value: unknown) { bus.emit(name, value); },
		on(name: string, receive: (event: unknown) => void) {
			bus.on(name, receive);
			return () => { bus.off(name, receive); };
		},
	} };
}

test("activity events are sanitized display projections, isolated to one host", () => {
	const pi = host();
	const entries: Activity[] = [];
	const off = watchActivity(pi, event => entries.push(event));
	const item = { source: "jobs", state: "running" as const, id: "1", label: "\x1b[31mTest\njob\x1b[0m", extra: "private" };
	publishActivity(host(), item);
	pi.events.emit("pi.activity.v1", { ...item, state: "wrong" });
	publishActivity(pi, item);
	off();
	publishActivity(pi, item);
	assert.deepEqual(entries, [{ source: "jobs", state: "running", id: "1", label: "Test job", detail: undefined }]);
});

test("only the display projection crosses the Activity bus, even with a structurally wider publisher", () => {
	const pi = host();
	const raw: unknown[] = [];
	pi.events.on("pi.activity.v1", value => raw.push(value));
	const event = { source: "jobs", state: "running" as const, id: "worker", label: "ok\u202e!",
		detail: "x".repeat(900), prompt: "not for subscribers" };
	publishActivity(pi, event);
	assert.deepEqual(raw, [{ source: "jobs", state: "running", id: "worker", label: "ok !", detail: "x".repeat(240) }]);
});

test("discovery ignores malformed offers, selects the first valid service and withdraws across calls", async () => {
	const pi = host(), ctx = {} as ExtensionCommandContext;
	const seen: string[] = [];
	pi.events.on("pi.visible-history.v1", handler => {
		assert.equal(typeof handler, "function");
		(handler as (offer: unknown) => void)("not a callback");
	});
	const stop = offerHistory(pi, async (_, id) => { seen.push(id); });
	const other = offerHistory(pi, async () => { seen.push("second"); });
	assert.equal(await openHistory(pi, ctx, "x"), true);
	stop();
	assert.equal(await openHistory(pi, ctx, "x"), true);
	other();
	assert.equal(await openHistory(pi, ctx, "x"), false);
	assert.deepEqual(seen, ["x", "second"]);
	const release = offerSelection(pi, async (_, src) => { seen.push(src.text); });
	await selectionPicker(pi)?.(ctx, { label: "test", text: "selection" });
	assert.equal(seen.at(-1), "selection");
	release();
	assert.equal(selectionPicker(pi), undefined);
	const run = async () => undefined;
	const off = offerCheckRunner(pi, run);
	assert.equal(checkRunner(pi), run);
	off();
	assert.equal(checkRunner(pi), undefined);
	const deny = offerJobPermission(pi, () => ({ decision: "deny", reason: "blocked" }));
	assert.equal(jobPermission(pi)?.(ctx).decision, "deny");
	deny();
	assert.equal(jobPermission(pi), undefined);
});

test("optional services are local and can be withdrawn without leaving stale handlers", async () => {
	const pi = host();
	const ctx = {} as ExtensionCommandContext;
	assert.equal(await askSideQuestion(pi, ctx, "draft"), false);
	assert.equal(sharedTasks(pi), undefined);
	const off = offerSideEditor(pi, async (current, value) => current === ctx && value === "draft");
	const stop = offerTasks(pi, id => id);
	let inspected: string | undefined;
	const release = offerActivityPanel(pi, "tasks", async (_, id) => { inspected = id; });
	assert.equal(findActivityPanel(pi, "jobs"), undefined);
	await findActivityPanel(pi, "tasks")!(ctx, "t2");
	assert.equal(inspected, "t2");
	release();
	assert.equal(findActivityPanel(pi, "tasks"), undefined);
	assert.equal(await askSideQuestion(pi, ctx, "draft"), true);
	assert.equal(sharedTasks(pi)?.("worker", [], "list"), "worker");
	off(); stop();
	assert.equal(await askSideQuestion(pi, ctx, "draft"), false);
	assert.equal(sharedTasks(pi), undefined);
});
