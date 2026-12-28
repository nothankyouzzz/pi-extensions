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

test("registers the checklist tools and /tasks only for coordinators, with strict schemas", t => {
	const h = harness(t);
	assert.deepEqual([...h.tools.keys()], ["task_create", "task_list", "task_get", "task_update", "task_archive"]);
	assert.deepEqual([...h.commands.keys()], ["tasks"]);
	for (const exact of ["archive", "archived"]) assert.equal(h.commands.get("tasks")!.getArgumentCompletions?.(exact), null);
	const fields: Record<string, string[]> = {
		task_create: ["title", "status", "owner", "notes", "dependencies"],
		task_list: ["status", "owner", "blocked", "limit", "offset", "archived"],
		task_archive: [],
		task_get: ["id"],
		task_update: ["id", "title", "status", "owner", "notes", "dependencies"],
	};
	for (const [name, tool] of h.tools) {
		assert.notEqual(tool.defaultActive, false);
		assert.equal(tool.executionMode, "sequential");
		const schema = tool.parameters as unknown as { additionalProperties?: boolean; properties: Record<string, unknown> };
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(Object.keys(schema.properties), fields[name]);
		assert.match(tool.promptSnippet ?? "", /task/i);
	}
	assert.deepEqual(
		(h.tools.get("task_create")!.parameters as unknown as { required: string[] }).required,
		["title"],
	);
	assert.deepEqual(
		(h.tools.get("task_update")!.parameters as unknown as { required: string[] }).required,
		["id"],
	);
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
	assert.match((await h.call("task_list")).text, /t1 \[pending\] Check the deployment notes/);
	await h.run("add    ");
	assert.equal(h.sm.getBranch().length, 1);
});

test("create, update, get and list persist entries, show progress and emit safe activity", async t => {
	const h = harness(t);
	await h.emit("session_start", { reason: "startup" });
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
	assert.equal(h.activities.length, 0);

	const first = await h.call("task_create", { title: "Draft spec", owner: "Alice", notes: "private note SSR-TOKEN" });
	assert.match(first.text, /^Created t1\./);
	assert.match(first.text, /t1 \[pending\] Draft spec/);
	assert.match(first.text, /Notes:\n  private note SSR-TOKEN/);
	assert.equal((first.details.task as Record<string, unknown>).id, "t1");
	assert.equal(h.sm.getEntries().length, 1);
	assert.equal(h.sm.getEntries()[0].type, "custom");
	assert.equal((h.sm.getEntries()[0] as { customType: string }).customType, ENTRY_TYPE);
	assert.equal(h.statuses.get("statusline:tasks"), "0/1 done");
	assert.deepEqual(h.activities, [
		{ source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" },
	]);
	assert.doesNotMatch(JSON.stringify(h.activities), /private note|SSR-TOKEN|Draft spec|Alice/);

	const second = await h.call("task_create", { title: "Build", owner: "Bob", dependencies: ["t1"] });
	assert.match(second.text, /^Created t2\./);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 blocked");
	assert.deepEqual(h.activities.at(-1), {
		source: "tasks", id: "t2", label: "Task t2", state: "pending", detail: "blocked",
	});
	assert.doesNotMatch(JSON.stringify(h.activities), /owner:|Alice|Bob|Build|Draft spec/);
	assert.equal(h.activities.some(activity => activity.state === "waiting"), false, "pending tasks never raise waiting attention");

	const beforeFailure = h.sm.getEntries().length;
	const activitiesBefore = h.activities.length;
	await assert.rejects(h.call("task_update", { id: "t2", status: "in_progress" }),
		/Cannot start t2: blocked by t1 \(pending\)/);
	assert.equal(h.sm.getEntries().length, beforeFailure);
	assert.equal(h.activities.length, activitiesBefore);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 blocked");
	await assert.rejects(h.call("task_update", { id: "t1", dependencies: ["t2"] }),
		/Dependency cycle: t1 depends on t2, t2 depends on t1/);
	await assert.rejects(h.call("task_update", { id: "t9", status: "pending" }), /Task t9 was not found/);
	await assert.rejects(h.call("task_get", { id: "t9" }), /Task t9 was not found/);
	await assert.rejects(h.call("task_create", { title: "Orphan", dependencies: ["t9"] }), /Unknown dependency t9/);
	assert.equal(h.sm.getEntries().length, beforeFailure);

	const list = await h.call("task_list", {});
	assert.match(list.text, /^2 tasks · 0\/2 completed · 1 blocked/);
	assert.match(list.text, /t1 \[pending\] Draft spec — owner: Alice/);
	assert.match(list.text, /t2 \[pending\] Build — owner: Bob · blocked by t1/);
	assert.equal((list.details.tasks as unknown[]).length, 2);
	const blocked = await h.call("task_list", { blocked: true });
	assert.match(blocked.text, /^Showing 1 of 2 tasks \(blocked\)/);
	assert.match(blocked.text, /t2 \[pending\]/);
	const alice = await h.call("task_list", { owner: "alice" });
	assert.match(alice.text, /Showing 1 of 2 tasks \(owner alice\)/);
	assert.match(alice.text, /t1 \[pending\]/);
	const pending = await h.call("task_list", { status: "pending", owner: "Bob" });
	assert.match(pending.text, /t2 \[pending\]|t2 \[pending\] Build/);
	const none = await h.call("task_list", { status: "completed" });
	assert.match(none.text, /No tasks match/);

	await h.call("task_update", { id: "t1", status: "in_progress" });
	assert.deepEqual(h.activities.at(-1), {
		source: "tasks", id: "t1", label: "Task t1", state: "running", detail: "in progress",
	});
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 active · 1 blocked");

	await h.call("task_update", { id: "t1", status: "completed" });
	const lastTwo = h.activities.slice(-2);
	assert.deepEqual(lastTwo[0], {
		source: "tasks", id: "t1", label: "Task t1", state: "done", detail: "completed",
	});
	assert.deepEqual(lastTwo[1], {
		source: "tasks", id: "t2", label: "Task t2", state: "pending", detail: "ready",
	});
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done");

	// Completing the blocker never starts or completes dependent work.
	const got = await h.call("task_get", { id: "t2" });
	assert.match(got.text, /t2 \[pending\] Build/);
	assert.match(got.text, /Blocked by:\n  t1 \[completed\] Draft spec/);
	assert.match(got.text, /Blocks: none/);
	const stillPending = await h.call("task_list", { status: "pending" });
	assert.match(stillPending.text, /t2 \[pending\] Build — owner: Bob/);
	assert.doesNotMatch(stillPending.text, /blocked by t1/);

	await h.call("task_update", { id: "t2", status: "in_progress" });
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done · 1 active");
	await h.call("task_update", { id: "t2", status: "completed" });
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
	assert.match((await h.call("task_list")).text, /2 archived/);
	const complete = await h.call("task_list", { status: "completed" });
	assert.doesNotMatch((await h.call("task_list", { archived: false, status: "completed" })).text, /Draft spec/);
	assert.match(complete.text, /Showing 2 of 2 tasks \(status completed\)/);

	const entries = h.sm.getEntries().length;
	const noop = await h.call("task_update", { id: "t2", status: "completed" });
	assert.match(noop.text, /^t2 unchanged\./);
	assert.equal(noop.details.changed, false);
	assert.equal(h.sm.getEntries().length, entries);
	assert.deepEqual(h.activities.slice(-2).map(a => a.state), ["removed", "removed"]);
});

test("old full batches fold without writes; reopening and cross-batch dependencies use the real graph", async t => {
	const sm = SessionManager.inMemory();
	for (let n = 1; n <= 41; n++) sm.appendCustomEntry(ENTRY_TYPE, {
		version: 1, action: "create", task: { id: "t" + n, title: "Old " + n, status: "completed", dependencies: [] },
	});
	const h = harness(t, { session: sm });
	await h.emit("session_start", { reason: "reload" });
	assert.match((await h.call("task_list")).text, /41 archived/);
	assert.equal(h.activities.length, 0);
	assert.equal(sm.getEntries().length, 41);
	const opened = h.run("");
	await Promise.resolve();
	assert.match(h.render(), /41 archived/);
	assert.doesNotMatch(h.render(), /Old 1/);
	h.key("a");
	assert.match(h.render(), /Archived/);
	assert.match(h.render(), /t41 Old 41/);
	h.key("s");
	assert.match((await h.call("task_list")).text, /pending/);
	h.key(ESC);
	await opened;
	await h.run("restore t2");
	assert.match((await h.call("task_get", { id: "t2" })).text, /pending/);
	await h.call("task_create", { title: "New", dependencies: ["t3"] });
	assert.match((await h.call("task_list")).text, /t42 \[pending\] New(?!.*blocked)/);
	assert.equal(h.statuses.get("statusline:tasks"), "0/3 done");
	await h.call("task_update", { id: "t42", status: "in_progress" });
	await assert.rejects(h.call("task_update", { id: "t3", status: "pending" }), /depends on it/);
	await h.emit("session_compact");
	assert.equal(h.statuses.get("statusline:tasks"), "0/3 done · 1 active");
});

test("early archive never hides unfinished work and is atomic across branch replay", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "One" });
	await h.call("task_create", { title: "Two", dependencies: ["t1"] });
	await h.call("task_update", { id: "t1", status: "completed" });
	const before = h.sm.getLeafId()!;
	h.failAppend("disk full");
	await assert.rejects(h.call("task_archive"), /disk full/);
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done");
	h.failAppend(undefined);
	await h.call("task_archive");
	const after = h.sm.getLeafId()!;
	await h.call("task_archive");
	assert.equal(h.sm.getLeafId(), after);
	assert.equal(h.statuses.get("statusline:tasks"), "0/1 done");
	assert.doesNotMatch((await h.call("task_list")).text, /One|blocked/);
	await h.emit("session_compact");
	assert.match((await h.call("task_list", { archived: true })).text, /One/);
	h.sm.branch(before);
	await h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:tasks"), "1/2 done");
	h.sm.branch(after);
	await h.emit("session_tree");
	assert.equal(h.statuses.get("statusline:tasks"), "0/1 done");
});

test("reopening a blocker or clearing required fields is rejected without losing state", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "One" });
	await h.call("task_create", { title: "Two", dependencies: ["t1"] });
	await h.call("task_update", { id: "t1", status: "completed" });
	await h.call("task_update", { id: "t2", status: "completed" });
	const entries = h.sm.getEntries().length;
	await assert.rejects(h.call("task_update", { id: "t1", status: "pending" }),
		/Cannot move t1 to pending: t2 \(completed\) depends on it/);
	await assert.rejects(h.call("task_update", { id: "t1", status: "in_progress" }),
		/Cannot move t1 to in_progress: t2 \(completed\) depends on it/);
	await assert.rejects(h.call("task_update", { id: "t1", title: "   " }), /title must not be blank/);
	await assert.rejects(h.call("task_update", { id: "t1" }), /Nothing to update/);
	assert.equal(h.sm.getEntries().length, entries);
	const got = await h.call("task_get", { id: "t1" });
	assert.match(got.text, /t1 \[completed\] One/);

	const cleared = await h.call("task_update", { id: "t2", owner: "Bob", notes: "note" });
	assert.match(cleared.text, /Owner: Bob\n/);
	const clear = await h.call("task_update", { id: "t2", owner: "", notes: "", dependencies: [] });
	assert.match(clear.text, /Owner: none/);
	assert.match(clear.text, /Blocked by: none/);
	assert.match(clear.text, /Notes: none/);
});

test("a storage failure leaves state, entries, activity and status unchanged", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "One" });
	const entries = h.sm.getEntries().length;
	const activities = h.activities.length;
	const status = h.statuses.get("statusline:tasks");
	h.failAppend("disk full");
	await assert.rejects(h.call("task_create", { title: "Two" }), /disk full/);
	await assert.rejects(h.call("task_update", { id: "t1", status: "in_progress" }), /disk full/);
	assert.equal(h.sm.getEntries().length, entries);
	assert.equal(h.activities.length, activities);
	assert.equal(h.statuses.get("statusline:tasks"), status);
	assert.match((await h.call("task_list", {})).text, /1 task · 0\/1 completed/);

	const opened = h.run("");
	await Promise.resolve();
	h.key("s");
	assert.match(h.render(), /disk full/);
	assert.equal(h.sm.getEntries().length, entries);
	assert.equal(h.activities.length, activities);
	h.failAppend(undefined);
	h.key("s");
	assert.equal(h.sm.getEntries().length, entries + 1);
	assert.match(h.render(), /t1 → in progress/);
	h.key(ESC);
	await opened;
});

test("RPC and print-style contexts never publish status or activity, but tools and /tasks text work", async t => {
	const h = harness(t, { mode: "rpc" });
	await h.emit("session_start");
	await h.call("task_create", { title: "RPC task" });
	await h.call("task_update", { id: "t1", status: "in_progress" });
	assert.equal(h.activities.length, 0);
	assert.equal(h.statuses.size, 0);
	assert.equal(h.writes.length, 0);
	assert.equal(h.sm.getEntries().length, 2);
	await h.run("");
	assert.equal(h.notices.at(-1)!.level, "info");
	assert.match(h.notices.at(-1)!.text, /1 task · 0\/1 completed · 1 in progress/);
	assert.match(h.notices.at(-1)!.text, /t1 \[in_progress\] RPC task/);
	await h.run("blocked");
	assert.match(h.notices.at(-1)!.text, /No tasks match/);
	await h.run("nonsense");
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.text, /Usage: \/tasks/);
	assert.equal(h.activities.length, 0);
	assert.equal(h.statuses.size, 0);
});

test("/tasks TUI command opens filters, details and safe status controls; viewing writes nothing", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "One", notes: "detail note" });
	await h.call("task_create", { title: "Two", dependencies: ["t1"] });
	const entries = h.sm.getEntries().length;
	const writesBefore = h.writes.length;
	const opened = h.run("");
	await Promise.resolve();
	assert.ok(h.overlay);
	assert.match(h.render(), /Tasks · 0\/2 done/);
	assert.match(h.render(), /t1 One/);
	assert.match(h.render(), /blocked by t1/);
	assertFits(h.drawLines(96), 96, 24);
	h.key(ENTER);
	assert.match(h.render(), /Tasks · t1 · Pending/);
	assert.match(h.render(), /detail note/);
	h.key(ENTER);
	h.key(DOWN);
	h.key("s");
	assert.match(h.render(), /Cannot start t2: blocked by t1 \(pending\)/);
	assert.equal(h.sm.getEntries().length, entries, "a rejected update persists nothing");
	h.key(UP);
	h.key("s");
	assert.equal(h.sm.getEntries().length, entries + 1, "status update persists one entry");
	assert.match(h.render(), /t1 → in progress/);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done · 1 active · 1 blocked");
	assert.equal(h.activities.at(-1)?.id, "t1");
	assert.equal(h.activities.at(-1)?.state, "running");
	assert.equal(h.activities.at(-1)?.detail, "in progress");
	h.key("f");
	assert.match(h.render(), /Tasks · 0\/2 done · Pending/);
	assert.match(h.render(), /t2 Two/);
	assert.doesNotMatch(h.render(), /t1 One/);
	h.key(ESC);
	await opened;
	assert.equal(h.overlayClosed, true);
	assert.ok(h.writes.length > writesBefore);
	// Closing and re-opening another filter only reads.
	const entriesAfter = h.sm.getEntries().length;
	const filtered = h.run("blocked");
	await Promise.resolve();
	assert.match(h.render(), /Tasks · 0\/2 done · Blocked/);
	assert.match(h.render(), /t2 Two/);
	assert.doesNotMatch(h.render(), /t1 One/);
	h.key(ESC);
	await filtered;
	assert.equal(h.sm.getEntries().length, entriesAfter);
});

test("branch navigation restores only the active branch and republishes generic live activity", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "A" });
	const leafA = h.sm.getLeafId()!;
	await h.call("task_create", { title: "B" });
	const leafB = h.sm.getLeafId()!;
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done");

	h.sm.branch(leafA);
	await h.emit("session_tree", { newLeafId: leafA, oldLeafId: leafB });
	assert.equal(h.statuses.get("statusline:tasks"), "0/1 done");
	assert.deepEqual(h.activities.at(-1), { source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" });
	assert.doesNotMatch(JSON.stringify(h.activities), /"A"|"B"|label":"A"|label":"B"/);
	let list = await h.call("task_list", {});
	assert.match(list.text, /1 task · 0\/1 completed/);
	assert.match(list.text, /t1 \[pending\] A/);
	assert.doesNotMatch(list.text, /t2|\bB\b/);

	const c = await h.call("task_create", { title: "C" });
	assert.equal((c.details.task as { id: string }).id, "t2", "a branch-local ID can be reused on its own path");
	const leafC = h.sm.getLeafId()!;
	list = await h.call("task_list", {});
	assert.match(list.text, /t2 \[pending\] C/);
	assert.doesNotMatch(list.text, /B/);
	assert.equal(h.statuses.get("statusline:tasks"), "0/2 done");

	h.sm.branch(leafB);
	await h.emit("session_tree", { newLeafId: leafB, oldLeafId: leafC });
	list = await h.call("task_list", {});
	assert.match(list.text, /t1 \[pending\] A/);
	assert.match(list.text, /t2 \[pending\] B/);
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
	await h.call("task_create", { title: "Shared", notes: "private note", dependencies: [] });
	await h.call("task_create", { title: "Blocked", dependencies: ["t1"] });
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
	assert.match(stored.text, /t1 \[completed\] Shared — owner: @a/);
	assert.match(stored.text, /t2 \[in_progress\] Blocked — owner: @b/);

	await h.emit("session_shutdown", { reason: "quit" });
	assert.equal(sharedTasks(h.pi), undefined, "shutdown withdraws access");
	assert.throws(() => access("a", ids, "list"), /revoked|not active/);
});

test("branch switches revoke stale task access handles even when IDs collide; compaction keeps access", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "A" });
	const leafA = h.sm.getLeafId()!;
	await h.call("task_create", { title: "B" });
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
	const c = await h.call("task_create", { title: "C" });
	assert.equal((c.details.task as { id: string }).id, "t2");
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

	// A further branch switch revokes the previously current handle too.
	h.sm.branch(leafB);
	await h.emit("session_tree", { newLeafId: leafB, oldLeafId: h.sm.getLeafId() ?? leafA });
	assert.throws(() => current("w", ["t1"], "list"), /revoked after the branch changed/);
	assert.ok(sharedTasks(h.pi));
});

test("task_list caps response size with offset pagination while task_get reads every task", async t => {
	const h = harness(t);
	await h.emit("session_start");
	for (let i = 1; i <= 25; i++) {
		await h.call("task_create", { title: `Task number ${i}`, ...(i === 1 ? { notes: "private list note" } : {}) });
	}
	const first = await h.call("task_list", {});
	assert.match(first.text, /^Showing 1–20 of 25 matching tasks/);
	assert.match(first.text, /t1 \[pending\] Task number 1/);
	assert.match(first.text, /t20 \[pending\] Task number 20/);
	assert.doesNotMatch(first.text, /t21 \[pending\]|private list note/);
	assert.match(first.text, /More tasks available: call task_list with offset=20/);
	assert.match(first.text, /Use task_get <id> for one task's full details/);
	assert.deepEqual(first.details.pagination, {
		total: 25, matched: 25, offset: 0, limit: 20, returned: 20, truncated: true, nextOffset: 20,
	});
	assert.equal((first.details.tasks as unknown[]).length, 20);
	assert.doesNotMatch(JSON.stringify(first.details), /private list note/);
	assert.ok(first.text.length < 8_000, `bounded list text: ${first.text.length}`);
	assert.ok(JSON.stringify(first.details).length < 12_000);

	const second = await h.call("task_list", { offset: 20 });
	assert.match(second.text, /^Showing 21–25 of 25 matching tasks/);
	assert.match(second.text, /t21 \[pending\] Task number 21/);
	assert.match(second.text, /t25 \[pending\] Task number 25/);
	assert.doesNotMatch(second.text, /Task number 20/);
	assert.match(second.text, /Use offset=0 for the first page/);
	assert.deepEqual(second.details.pagination, {
		total: 25, matched: 25, offset: 20, limit: 20, returned: 5, truncated: true,
	});
	assert.equal((second.details.tasks as unknown[]).length, 5);

	const middle = await h.call("task_list", { limit: 3, offset: 2 });
	assert.match(middle.text, /^Showing 3–5 of 25 matching tasks/);
	assert.match(middle.text, /t3 \[pending\] Task number 3/);
	assert.match(middle.text, /t5 \[pending\] Task number 5/);
	assert.doesNotMatch(middle.text, /Task number 2|Task number 6/);
	assert.equal((middle.details.pagination as { nextOffset: number }).nextOffset, 5);

	const get = await h.call("task_get", { id: "t25" });
	assert.match(get.text, /t25 \[pending\] Task number 25/);
	const getFirst = await h.call("task_get", { id: "t1" });
	assert.match(getFirst.text, /private list note/);

	const beyond = await h.call("task_list", { offset: 100 });
	assert.match(beyond.text, /No tasks at offset 100: 25 matching tasks/);
	assert.match(beyond.text, /Use offset=0 for the first page; task_get <id> still reads any task/);
	assert.equal((beyond.details.tasks as unknown[]).length, 0);
	assert.deepEqual(beyond.details.pagination, {
		total: 25, matched: 25, offset: 100, limit: 20, returned: 0, truncated: true,
	});

	await h.call("task_update", { id: "t1", status: "completed" });
	const filteredBeyond = await h.call("task_list", { status: "completed", offset: 5 });
	assert.match(filteredBeyond.text, /No tasks at offset 5: 1 matching task \(status completed\)/);
	assert.match(filteredBeyond.text, /Use offset=0 for the first page/);

	for (const limit of [0, 51, 2.5, "2" as never]) {
		await assert.rejects(h.call("task_list", { limit }), /limit must be an integer from 1 to 50/);
	}
	for (const offset of [-1, 1.5, "1" as never]) {
		await assert.rejects(h.call("task_list", { offset }), /offset must be a non-negative integer/);
	}
});

test("task_list max page stays bounded with long titles and owners; notes stay out of lists", async t => {
	const h = harness(t);
	await h.emit("session_start");
	const longTitle = "任务标题".repeat(50);
	const longOwner = "owner-name-".repeat(7);
	for (let i = 0; i < 55; i++) {
		await h.call("task_create", { title: longTitle, owner: longOwner, notes: "secret note " + i });
	}
	const page = await h.call("task_list", { limit: 50 });
	assert.match(page.text, /^Showing 1–50 of 55 matching tasks/);
	assert.equal((page.details.tasks as unknown[]).length, 50);
	assert.ok(page.text.length < 25_000, `bounded long-title text: ${page.text.length}`);
	assert.ok(JSON.stringify(page.details).length < 50_000, "bounded long-title details");
	assert.doesNotMatch(page.text + JSON.stringify(page.details), /secret note/);
});

test("activity labels stay generic and pending tasks never emit waiting attention", async t => {
	const h = harness(t);
	await h.emit("session_start");
	await h.call("task_create", { title: "Secret title", owner: "Alice", notes: "private note" });
	await h.call("task_create", { title: "Dependent title", owner: "Bob", notes: "private two", dependencies: ["t1"] });
	assert.deepEqual(h.activities, [
		{ source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" },
		{ source: "tasks", id: "t2", label: "Task t2", state: "pending", detail: "blocked" },
	]);
	assert.doesNotMatch(JSON.stringify(h.activities), /Secret|Dependent|Alice|Bob|private|owner:/);

	await h.call("task_update", { id: "t1", status: "in_progress" });
	assert.deepEqual(h.activities.at(-1), {
		source: "tasks", id: "t1", label: "Task t1", state: "running", detail: "in progress",
	});
	await h.call("task_update", { id: "t1", status: "completed" });
	assert.deepEqual(h.activities.slice(-2), [
		{ source: "tasks", id: "t1", label: "Task t1", state: "done", detail: "completed" },
		{ source: "tasks", id: "t2", label: "Task t2", state: "pending", detail: "ready" },
	]);
	assert.equal(h.activities.some(activity => activity.state === "waiting" || activity.state === "failed"), false);

	// A restored pending checklist also republishes without waiting attention.
	const restored = harness(t, { session: h.sm });
	await restored.emit("session_start", { reason: "reload" });
	assert.ok(restored.activities.length >= 2);
	assert.ok(restored.activities.every(activity =>
		activity.source === "tasks" && /^Task t\d+$/.test(activity.label) && activity.state !== "waiting"));
	assert.doesNotMatch(JSON.stringify(restored.activities), /Secret|Dependent|Alice|Bob|private|owner:/);

	const before = h.activities.length;
	await h.emit("session_shutdown", { reason: "quit" });
	assert.ok(h.activities.length > before);
	assert.ok(h.activities.slice(before).every(activity => activity.state === "removed" && /^Task t\d+$/.test(activity.label)));
});

test("reload and compaction replay entries on the active branch; shutdown clears TUI state", async t => {
	const sm = SessionManager.inMemory();
	const h = harness(t, { session: sm });
	await h.emit("session_start", { reason: "startup" });
	await h.call("task_create", { title: "Survives compaction", owner: "Alice" });
	const firstEntry = sm.getBranch()[0].id;
	await h.call("task_create", { title: "Second", dependencies: ["t1"] });
	await h.call("task_update", { id: "t1", status: "completed" });
	const before = await h.call("task_list", {});
	assert.match(before.text, /2 tasks · 1\/2 completed/);

	sm.appendCompaction("summary", firstEntry, 120);
	await h.emit("session_compact", { reason: "manual" });
	assert.match((await h.call("task_list", {})).text, /2 tasks · 1\/2 completed/);

	await h.emit("session_shutdown", { reason: "reload" });
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
	assert.equal(h.activities.slice(-2).length, 2);
	assert.ok(h.activities.slice(-2).every(a => a.state === "removed" && a.label.startsWith("Task ")));
	await assert.rejects(h.call("task_list", {}), /not active/);

	// A fresh extension instance on the same session replays the active branch.
	const h2 = harness(t, { session: sm });
	await h2.emit("session_start", { reason: "reload" });
	const reopened = await h2.call("task_list", {});
	assert.match(reopened.text, /2 tasks · 1\/2 completed/);
	assert.match(reopened.text, /t1 \[completed\] Survives compaction/);
	assert.equal(h2.statuses.get("statusline:tasks"), "1/2 done");
	assert.ok(h2.activities.some(a => a.id === "t1" && a.state === "done" && a.label === "Task t1" && a.detail === "completed"));
	assert.ok(h2.activities.some(a => a.id === "t2" && a.state === "pending" && a.label === "Task t2" && a.detail === "ready"));
	assert.doesNotMatch(JSON.stringify(h2.activities), /Survives compaction|Second|Alice/);
});

test("fork replays the forked active path, and a new empty session resets the checklist", async t => {
	const original = SessionManager.inMemory();
	const h = harness(t, { session: original });
	await h.emit("session_start");
	await h.call("task_create", { title: "A" });
	const leafA = original.getLeafId()!;
	await h.call("task_create", { title: "B" });
	original.branch(leafA);
	await h.emit("session_tree", {});
	await h.call("task_create", { title: "C" });
	const forkedPath = original.getBranch();
	const header = original.getHeader()!;
	const forked = SessionManager.inMemory(undefined, undefined, [header, ...forkedPath] as never);
	const fork = harness(t, { session: forked });
	await fork.emit("session_start", { reason: "fork" });
	const list = await fork.call("task_list", {});
	assert.match(list.text, /2 tasks · 0\/2 completed/);
	assert.match(list.text, /t1 \[pending\] A/);
	assert.match(list.text, /t2 \[pending\] C/);
	assert.doesNotMatch(list.text, /B/);
	assert.equal(fork.statuses.get("statusline:tasks"), "0/2 done");

	// Session shutdown plus a fresh empty session keeps no old checklist state or UI.
	const empty = SessionManager.inMemory();
	const reset = harness(t, { session: empty, mode: "tui" });
	await reset.emit("session_start", { reason: "new" });
	const emptyList = await reset.call("task_list", {});
	assert.match(emptyList.text, /No tasks yet/);
	assert.equal(reset.statuses.get("statusline:tasks"), undefined);
	const created = await reset.call("task_create", { title: "Fresh" });
	assert.equal((created.details.task as { id: string }).id, "t1");

	// Same extension instance: a new empty session clears old tasks and republishes nothing.
	h.useSession(SessionManager.inMemory());
	const activityCount = h.activities.length;
	await h.emit("session_start", { reason: "new" });
	assert.equal(h.activities.length, activityCount, "empty branch publishes no stale task activity");
	assert.match((await h.call("task_list", {})).text, /No tasks yet/);
	assert.equal(h.statuses.get("statusline:tasks"), undefined);
});
