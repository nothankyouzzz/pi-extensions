import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import {
	SessionManager, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { watchActivity, type Activity } from "@nothankyouzzz/pi-contracts/activity";
import { sharedTasks } from "@nothankyouzzz/pi-contracts/tasks";
import { assertFits, theme as plainTheme } from "../../../test-utils/tui.ts";
import tasks from "../src/index.ts";
import { ENTRY_TYPE } from "../src/model.ts";

interface HarnessOptions {
	mode?: string;
	worker?: boolean;
	session?: SessionManager;
}

function harness(t: TestContext, options: HarnessOptions = {}) {
	const previous = { ...process.env };
	process.env.PI_AGENT_ROLE = options.worker ? "worker" : "";
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SWARM_MEMBER;
	t.after(() => {
		for (const key of ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"]) {
			if (previous[key] === undefined) delete process.env[key];
			else process.env[key] = previous[key];
		}
	});

	let sm = options.session ?? SessionManager.inMemory();
	const mode = options.mode ?? "tui";
	const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const events = {
		emit(channel: string, data: unknown) {
			for (const listener of [...(listeners.get(channel) ?? [])]) listener(data);
		},
		on(channel: string, listener: (data: unknown) => void) {
			let set = listeners.get(channel);
			if (!set) {
				set = new Set();
				listeners.set(channel, set);
			}
			set.add(listener);
			return () => set!.delete(listener);
		},
	};
	const activities: Activity[] = [];
	const statuses = new Map<string, string | undefined>();
	const writes: [string, string | undefined][] = [];
	const notices: { text: string; level: string }[] = [];
	let overlay: Component | undefined;
	let overlayClosed = false;
	let appendFailure: string | undefined;

	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		get sessionManager() { return sm; },
		ui: {
			theme: plainTheme,
			notify(text: string, level: string) { notices.push({ text, level }); },
			setStatus(name: string, value?: string) {
				statuses.set(name, value);
				writes.push([name, value]);
			},
			custom(factory: (...args: unknown[]) => Component) {
				return new Promise<void>(resolve => {
					overlayClosed = false;
					overlay = factory(
						{ terminal: { rows: 24 }, requestRender() {} },
						plainTheme,
						getKeybindings(),
						() => { overlayClosed = true; resolve(); },
					);
				});
			},
		},
	} as unknown as ExtensionCommandContext;

	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => unknown) {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, command);
		},
		appendEntry(customType: string, data: unknown) {
			if (appendFailure) throw new Error(appendFailure);
			sm.appendCustomEntry(customType, data);
		},
		events,
	} as unknown as ExtensionAPI;
	watchActivity(pi, activity => activities.push(activity));
	tasks(pi);

	async function emit(name: string, payload: Record<string, unknown> = {}) {
		const handler = handlers.get(name);
		return handler ? await handler(payload, ctx) : undefined;
	}

	async function call(name: string, params: unknown = {}) {
		const tool = tools.get(name);
		assert.ok(tool, `missing tool ${name}`);
		const result = await tool.execute("test-call", params as never, undefined, undefined, ctx as never);
		const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
		return { text, details: result.details as Record<string, unknown>, isError: result.isError === true };
	}

	async function run(args = "") {
		const command = commands.get("tasks");
		assert.ok(command, "missing /tasks command");
		await command.handler(args, ctx);
	}

	function render(width = 96) {
		assert.ok(overlay, "no TUI overlay is open");
		return stripTerminalSequences(overlay.render(width).join("\n"));
	}

	return {
		ctx, pi, activities, statuses, writes, notices, tools, commands, handlers,
		get sm() { return sm; },
		useSession(session: SessionManager) { sm = session; },
		get overlay() { return overlay; },
		get overlayClosed() { return overlayClosed; },
		failAppend(message: string | undefined) { appendFailure = message; },
		emit, call, run, render,
		key(data: string) { assert.ok(overlay); overlay.handleInput!(data); },
		drawLines(width = 96) { assert.ok(overlay); return overlay.render(width); },
	};
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

test("only two coordinator tools; writes are atomic, named and return the new plan", async t => {
	const h = harness(t);
	await h.emit("session_start");
	assert.deepEqual([...h.tools.keys()].sort(), ["task_list", "task_write"]);
	for (const tool of h.tools.values()) assert.equal((tool.parameters as { additionalProperties?: boolean }).additionalProperties, false);
	const first = await h.call("task_write", { add: [
		{ name: "Build", status: "in_progress", notes: "private" }, { name: "Test", dependencies: ["Build"] },
	] });
	assert.match(first.text, /→ Build\n○ Test · blocked/);
	assert.doesNotMatch(JSON.stringify(first), /private|\bt[12]\b/);
	assert.equal(h.sm.getEntries().length, 1);
	assert.equal(h.sm.getLeafEntry()?.type, "custom");
	const entry = h.sm.getLeafEntry()!;
	assert.ok(entry.type === "custom" && entry.customType === ENTRY_TYPE && (entry.data as { version: number }).version === 2);
	const before = h.activities.length;
	for (const invalid of [{ add: [{ name: "Other" }], update: [{ name: "Test", status: "completed" }] },
		{ remove: ["Build"] }, { update: [{ id: "t1", name: "Build" }] }, { add: [{ name: "Other", status: "invalid" }] }]) {
		await assert.rejects(h.call("task_write", invalid));
	}
	assert.equal(h.sm.getEntries().length, 1);
	assert.equal(h.activities.length, before);
	assert.deepEqual(await h.call("task_list"), first);
	const next = await h.call("task_write", { update: [
		{ name: "Test", status: "in_progress" }, { name: "Build", status: "completed", rename: "Build API" },
	] });
	assert.equal(h.sm.getEntries().length, 2);
	assert.match(next.text, /✓ Build API\n→ Test/);
	assert.match((await h.call("task_list", { name: "Test" })).text, /"dependencies":\["Build API"\]/);
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done · 1 active");
	assert.doesNotMatch(JSON.stringify(h.activities), /Build|Test|private/);
	const last = await h.call("task_write", { update: [{ name: "Test", status: "completed" }] });
	assert.match(last.text, /All 2 tasks completed/);
	assert.deepEqual((await h.call("task_list")).details.tasks, []);
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
	assert.ok(h.activities.slice(-2).every(a => a.state === "removed"));
	await assert.rejects(h.call("task_list", { archived: true }));
	await assert.rejects(h.call("task_write", { update: [{ name: "Test", status: "pending" }] }));
	const archived = h.run("archived");
	await Promise.resolve();
	assert.match(h.render(), /Build API/);
	h.key("s");
	h.key(ESC);
	await archived;
	assert.equal(h.sm.getEntries().length, 3, "archive is read-only");
	await h.call("task_write", { add: [{ name: "Test" }] });
	assert.match((await h.call("task_write", { remove: ["Test"] })).text, /cleared/);
	assert.deepEqual((await h.call("task_list")).details.tasks, []);
});

test("workers register no tools, commands, handlers, activity or status", async t => {
	const h = harness(t, { worker: true });
	assert.equal(h.tools.size, 0);
	assert.equal(h.commands.size, 0);
	assert.equal(h.handlers.size, 0);
	assert.equal(h.activities.length, 0);
	await h.emit("session_start");
	assert.equal(h.statuses.size, 0);
	assert.equal(h.notices.length, 0);
});

test("a human can add a pending task without a model turn; both views see the same entry", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.run("add Check the deployment notes");
	assert.match((await h.call("task_list")).text, /○ Check the deployment notes/);
	await h.run("add    ");
	assert.equal(h.sm.getBranch().length, 1);
});

test("a storage failure leaves state, entries, activity and status unchanged", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "One" }] });
	const entries = h.sm.getEntries().length;
	const activities = h.activities.length;
	const status = h.statuses.get("statusline:tasks");
	h.failAppend("disk full");
	await assert.rejects(h.call("task_write", { add: [{ name: "Two" }] }), /disk full/);
	await assert.rejects(h.call("task_write", { update: [{ name: "One", status: "in_progress" }] }), /disk full/);
	assert.equal(h.sm.getEntries().length, entries);
	assert.equal(h.activities.length, activities);
	assert.equal(h.statuses.get("statusline:tasks"), status);
	assert.match((await h.call("task_list", {})).text, /Tasks · 0\/1 completed/);

	const opened = h.run("");
	await Promise.resolve();
	h.key("s");
	assert.match(h.render(), /disk full/);
	assert.equal(h.sm.getEntries().length, entries);
	assert.equal(h.activities.length, activities);
	h.failAppend(undefined);
	h.key("s");
	assert.equal(h.sm.getEntries().length, entries + 1);
	assert.match(h.render(), /One → in progress/);
	h.key(ESC);
	await opened;
});

test("RPC and print-style contexts never publish status or activity, but tools and /tasks text work", async t => {
	const h = harness(t, { mode: "rpc" });
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "RPC task" }] });
	await h.call("task_write", { update: [{ name: "RPC task", status: "in_progress" }] });
	assert.equal(h.activities.length, 0);
	assert.equal(h.statuses.size, 0);
	assert.equal(h.writes.length, 0);
	assert.equal(h.sm.getEntries().length, 2);
	await h.run("");
	assert.equal(h.notices.at(-1)!.level, "info");
	assert.match(h.notices.at(-1)!.text, /Tasks · 0\/1 completed/);
	assert.match(h.notices.at(-1)!.text, /→ RPC task/);
	await h.run("blocked");
	assert.match(h.notices.at(-1)!.text, /No matching tasks/);
	await h.run("nonsense");
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.text, /Usage: \/tasks/);
	assert.equal(h.activities.length, 0);
	assert.equal(h.statuses.size, 0);
});

test("/tasks TUI command opens filters, details and safe status controls; viewing writes nothing", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "One", notes: "detail note" }] });
	await h.call("task_write", { add: [{ name: "Two", dependencies: ["One"] }] });
	const entries = h.sm.getEntries().length;
	const writesBefore = h.writes.length;
	const opened = h.run("");
	await Promise.resolve();
	assert.ok(h.overlay);
	assert.match(h.render(), /Tasks · 0\/2 done/);
	assert.match(h.render(), /One/);
	assert.match(h.render(), /blocked by One/);
	assertFits(h.drawLines(96), 96, 24);
	h.key(ENTER);
	assert.match(h.render(), /Tasks · Pending/);
	assert.match(h.render(), /detail note/);
	h.key(ENTER);
	h.key(DOWN);
	h.key("s");
	assert.match(h.render(), /Cannot start Two: blocked by One \(pending\)/);
	assert.equal(h.sm.getEntries().length, entries, "a rejected update persists nothing");
	h.key(UP);
	h.key("s");
	assert.equal(h.sm.getEntries().length, entries + 1, "status update persists one entry");
	assert.match(h.render(), /One → in progress/);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 active · 1 blocked");
	assert.equal(h.activities.at(-1)?.id, "t1");
	assert.equal(h.activities.at(-1)?.state, "running");
	assert.equal(h.activities.at(-1)?.detail, "in progress");
	h.key("f");
	assert.match(h.render(), /Tasks · 0\/2 done · Pending/);
	assert.match(h.render(), /Two/);
	assert.doesNotMatch(h.render(), /\[~\] One/);
	h.key(ESC);
	await opened;
	assert.equal(h.overlayClosed, true);
	assert.ok(h.writes.length > writesBefore);
	// Closing and re-opening another filter only reads.
	const entriesAfter = h.sm.getEntries().length;
	const filtered = h.run("blocked");
	await Promise.resolve();
	assert.match(h.render(), /Tasks · 0\/2 done · Blocked/);
	assert.match(h.render(), /Two/);
	assert.doesNotMatch(h.render(), /\[~\] One/);
	h.key(ESC);
	await filtered;
	assert.equal(h.sm.getEntries().length, entriesAfter);
});

test("branch navigation restores only the active branch and republishes generic live activity", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "A" }] });
	const leafA = h.sm.getLeafId()!;
	await h.call("task_write", { add: [{ name: "B" }] });
	const leafB = h.sm.getLeafId()!;
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done");

	h.sm.branch(leafA);
	await h.emit("session_tree", { newLeafId: leafA, oldLeafId: leafB });
	assert.equal(h.statuses.get("statusline:tasks"), "0/1 done");
	assert.deepEqual(h.activities.at(-1), { source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" });
	assert.doesNotMatch(JSON.stringify(h.activities), /"A"|"B"|label":"A"|label":"B"/);
	let list = await h.call("task_list", {});
	assert.match(list.text, /Tasks · 0\/1 completed/);
	assert.match(list.text, /○ A/);
	assert.doesNotMatch(list.text, /t2|\bB\b/);

	const c = await h.call("task_write", { add: [{ name: "C" }] });
	assert.match(c.text, /○ C/);
	const leafC = h.sm.getLeafId()!;
	list = await h.call("task_list", {});
	assert.match(list.text, /○ C/);
	assert.doesNotMatch(list.text, /B/);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done");

	h.sm.branch(leafB);
	await h.emit("session_tree", { newLeafId: leafB, oldLeafId: leafC });
	list = await h.call("task_list", {});
	assert.match(list.text, /○ A/);
	assert.match(list.text, /○ B/);
	assert.doesNotMatch(list.text, /C/);
	assert.deepEqual(h.activities.slice(-2), [
		{ source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" },
		{ source: "tasks", id: "t2", label: "Task t2", state: "pending", detail: "ready" },
	]);
	assert.equal(h.activities.some(a => a.state === "waiting"), false);
	assert.doesNotMatch(JSON.stringify(h.activities), /owner:|"A"|"B"|"C"/);
});

test("scoped host IPC exposes only shared IDs, enforces ownership and omits notes", async t => {
	const h = harness(t);
	assert.equal(sharedTasks(h.pi), undefined, "not offered before the session starts");
	await h.emit("session_start");
	const access = sharedTasks(h.pi);
	assert.ok(access, "the coordinator offers scoped task access after session_start");
	await h.call("task_write", { add: [{ name: "Shared", notes: "private note", dependencies: [] }] });
	await h.call("task_write", { add: [{ name: "Blocked", dependencies: ["Shared"] }] });
	const ids = ["t1", "t2"];
	assert.doesNotMatch(JSON.stringify(access("a", ids, "list")), /private note/);
	assert.throws(() => access("a", ["t2"], "claim", "t1"), /not shared/);
	assert.throws(() => access("a", ids, "claim", "t2"), /blocked/);
	access("a", ids, "claim", "t1");
	assert.equal(h.sm.getEntries().length, 3);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 active · 1 blocked");
	assert.deepEqual(h.activities.at(-1), { source: "tasks", id: "t1", label: "Task t1", state: "running", detail: "in progress" });
	assert.doesNotMatch(JSON.stringify(h.activities), /private note|@a|@b|Shared|Blocked|owner:/);
	assert.equal(h.activities.some(a => a.state === "waiting"), false);
	assert.throws(() => access("b", ids, "claim", "t1"), /another owner/);
	assert.throws(() => access("b", ids, "complete", "t1"), /another owner/);
	access("a", ids, "complete", "t1");
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done");
	access("b", ids, "claim", "t2");
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done · 1 active");
	const stored = await h.call("task_list", {});
	assert.match(stored.text, /✓ Shared · @a/);
	assert.match(stored.text, /→ Blocked · @b/);

	await h.emit("session_shutdown", { reason: "quit" });
	assert.equal(sharedTasks(h.pi), undefined, "shutdown withdraws access");
	assert.throws(() => access("a", ids, "list"), /revoked|not active/);
});

test("branch switches revoke stale task access handles even when IDs collide; compaction keeps access", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "A" }] });
	const leafA = h.sm.getLeafId()!;
	await h.call("task_write", { add: [{ name: "B" }] });
	const leafB = h.sm.getLeafId()!;
	const oldHandle = sharedTasks(h.pi);
	assert.ok(oldHandle);
	assert.equal((oldHandle("w", ["t1"], "list") as { title: string }[])[0].title, "A");

	h.sm.branch(leafA);
	await h.emit("session_tree", { newLeafId: leafA, oldLeafId: leafB });
	assert.throws(() => oldHandle("w", ["t1"], "list"), /revoked after the branch changed/);
	assert.throws(() => oldHandle("w", ["t1"], "claim", "t1"), /revoked after the branch changed/);
	const current = sharedTasks(h.pi);
	assert.ok(current);
	assert.notEqual(current, oldHandle);

	// New branch reuses ID t2 for a different task; the old handle stays dead.
	const c = await h.call("task_write", { add: [{ name: "C" }] });
	assert.match(c.text, /○ C/);
	assert.throws(() => oldHandle("w", ["t1", "t2"], "list"), /revoked after the branch changed/);
	assert.throws(() => oldHandle("w", ["t2"], "claim", "t2"), /revoked after the branch changed/);
	assert.deepEqual((current("w", ["t1", "t2"], "list") as { id: string; title: string; blocked: boolean }[]).map(task => ({
		id: task.id, title: task.title, blocked: task.blocked,
	})), [{ id: "t1", title: "A", blocked: false }, { id: "t2", title: "C", blocked: false }]);
	assert.deepEqual(current("w", ["t2"], "claim", "t2"), { id: "t2", owner: "@w", status: "in_progress" });

	// Compaction replays state but does not revoke the current branch handle.
	h.sm.appendCompaction("summary", h.sm.getBranch()[0].id, 120);
	await h.emit("session_compact", { reason: "manual" });
	assert.equal(sharedTasks(h.pi), current, "compaction keeps the same live service handle");
	assert.equal((current("w", ["t2"], "list") as { status: string }[])[0].status, "in_progress");
	assert.throws(() => oldHandle("w", ["t2"], "list"), /revoked after the branch changed/);
	assert.deepEqual(current("w", ["t1"], "claim", "t1"), { id: "t1", owner: "@w", status: "in_progress" });

	// A no-op navigation keeps the grant. For an actual branch switch Pi
	// captures the previous ID before moving its session manager.
	const previous = h.sm.getLeafId()!;
	await h.emit("session_tree", { newLeafId: previous, oldLeafId: previous });
	assert.equal(sharedTasks(h.pi), current);
	h.sm.branch(leafB);
	await h.emit("session_tree", { newLeafId: leafB, oldLeafId: previous });
	assert.throws(() => current("w", ["t1"], "list"), /revoked after the branch changed/);
	assert.ok(sharedTasks(h.pi));
});

test("reload and compaction replay entries on the active branch; shutdown clears TUI state", async t => {
	const sm = SessionManager.inMemory();
	const h = harness(t, { session: sm });
	await h.emit("session_start", { reason: "startup" });
	await h.call("task_write", { add: [{ name: "Survives compaction", owner: "Alice" }] });
	const firstEntry = sm.getBranch()[0].id;
	await h.call("task_write", { add: [{ name: "Second", dependencies: ["Survives compaction"] }] });
	await h.call("task_write", { update: [{ name: "Survives compaction", status: "completed" }] });
	const before = await h.call("task_list", {});
	assert.match(before.text, /Tasks · 1\/2 completed/);

	sm.appendCompaction("summary", firstEntry, 120);
	await h.emit("session_compact", { reason: "manual" });
	assert.match((await h.call("task_list", {})).text, /Tasks · 1\/2 completed/);

	await h.emit("session_shutdown", { reason: "reload" });
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
	assert.equal(h.activities.slice(-2).length, 2);
	assert.ok(h.activities.slice(-2).every(a => a.state === "removed" && a.label.startsWith("Task ")));
	await assert.rejects(h.call("task_list", {}), /not active/);

	// A fresh extension instance on the same session replays the active branch.
	const h2 = harness(t, { session: sm });
	await h2.emit("session_start", { reason: "reload" });
	const reopened = await h2.call("task_list", {});
	assert.match(reopened.text, /Tasks · 1\/2 completed/);
	assert.match(reopened.text, /✓ Survives compaction/);
	assert.equal(h2.statuses.get("statusline:tasks"), "1/2 done");
	assert.ok(h2.activities.some(a => a.id === "t1" && a.state === "done" && a.label === "Task t1" && a.detail === "completed"));
	assert.ok(h2.activities.some(a => a.id === "t2" && a.state === "pending" && a.label === "Task t2" && a.detail === "ready"));
	assert.doesNotMatch(JSON.stringify(h2.activities), /Survives compaction|Second|Alice/);
});

test("fork replays the forked active path, and a new empty session resets the checklist", async t => {
	const original = SessionManager.inMemory();
	const h = harness(t, { session: original });
	await h.emit("session_start");
	await h.call("task_write", { add: [{ name: "A" }] });
	const leafA = original.getLeafId()!;
	await h.call("task_write", { add: [{ name: "B" }] });
	original.branch(leafA);
	await h.emit("session_tree", {});
	await h.call("task_write", { add: [{ name: "C" }] });
	const forkedPath = original.getBranch();
	const header = original.getHeader()!;
	const forked = SessionManager.inMemory(undefined, undefined, [header, ...forkedPath] as never);
	const fork = harness(t, { session: forked });
	await fork.emit("session_start", { reason: "fork" });
	const list = await fork.call("task_list", {});
	assert.match(list.text, /Tasks · 0\/2 completed/);
	assert.match(list.text, /○ A/);
	assert.match(list.text, /○ C/);
	assert.doesNotMatch(list.text, /B/);
	assert.equal(fork.statuses.get("statusline:tasks"), "0/2 done");

	// Session shutdown plus a fresh empty session keeps no old checklist state or UI.
	const empty = SessionManager.inMemory();
	const reset = harness(t, { session: empty, mode: "tui" });
	await reset.emit("session_start", { reason: "new" });
	const emptyList = await reset.call("task_list", {});
	assert.match(emptyList.text, /No current tasks/);
	assert.equal(reset.statuses.get("statusline:tasks"), undefined);
	const created = await reset.call("task_write", { add: [{ name: "Fresh" }] });
	assert.match(created.text, /○ Fresh/);

	// Same extension instance: a new empty session clears old tasks and republishes nothing.
	h.useSession(SessionManager.inMemory());
	const activityCount = h.activities.length;
	await h.emit("session_start", { reason: "new" });
	assert.equal(h.activities.length, activityCount, "empty branch publishes no stale task activity");
	assert.match((await h.call("task_list", {})).text, /No current tasks/);
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
});
