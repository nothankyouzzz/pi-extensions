import assert from "node:assert/strict";
import test from "node:test";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { context, host } from "./fake.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import tasks from "../../tasks/src/index.ts";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function noWorker(t: { after(fn: () => void): void }) {
	const old = {
		role: process.env.PI_AGENT_ROLE,
		subagent: process.env.PI_SUBAGENT_ID,
		swarm: process.env.PI_SWARM_MEMBER,
	};
	delete process.env.PI_AGENT_ROLE;
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SWARM_MEMBER;
	t.after(() => {
		for (const [key, value] of [
			["PI_AGENT_ROLE", old.role], ["PI_SUBAGENT_ID", old.subagent], ["PI_SWARM_MEMBER", old.swarm],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

test("viewing custom panes during a run never creates a prompt or a warning; real dialogs still do", async t => {
	noWorker(t);
	const h = host({ notifyDelayMs: 1 });
	const ctx = context();
	await h.fire("session_start", {}, ctx.value);
	await h.fire("agent_start", {}, ctx.value);
	await h.fire("ui_prompt_start", { kind: "custom" }, ctx.value);
	await delay(15);
	assert.equal((await h.call("activity_list", { source: "ui" })).total, 0);
	assert.equal(ctx.notices.length, 0);
	await h.fire("ui_prompt_end", { kind: "custom" }, ctx.value);
	for (const kind of ["confirm", "select", "input", "editor"]) {
		await h.fire("ui_prompt_start", { kind, title: "never copy" }, ctx.value);
		assert.equal((await h.call("activity_list", { source: "ui" })).entries[0].detail, kind);
		await delay(10);
		assert.match(ctx.notices.at(-1)!.message, /input|confirmation/i);
		assert.doesNotMatch(ctx.notices.at(-1)!.message, /never copy/);
		await h.fire("ui_prompt_end", { kind }, ctx.value);
	}
	assert.equal(ctx.notices.length, 4);
	await h.fire("session_shutdown", {}, ctx.value);
});

test("startup events survive session_start in order; tree and shutdown reset; agent and UI states are local metadata", async t => {
	noWorker(t);
	const h = host({ notifyDelayMs: 5 });
	const ctx = context();
	assert.ok(h.commands.has("activity"));
	assert.ok(h.tools.has("activity_list"));
	assert.equal(h.flags.get("activity-sound"), false);

	// Publishers may initialize during their own session_start before this extension's handler.
	publishActivity(h.pi, { source: "tasks", id: "a", label: "First task", state: "done" });
	publishActivity(h.pi, { source: "jobs", id: "b", label: "Second job", state: "running" });
	let list = await h.call("activity_list", {});
	assert.deepEqual(list.entries.map((entry: { id: string }) => entry.id), ["b", "a"]);
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	list = await h.call("activity_list", {});
	assert.deepEqual(list.entries.map((entry: { id: string }) => entry.id), ["b", "a"]);

	publishActivity(h.pi, { source: "swarm", id: "c", label: "Third worker", state: "waiting" });
	list = await h.call("activity_list", {});
	assert.deepEqual(list.entries.map((entry: { id: string }) => entry.id), ["c", "b", "a"]);

	await h.fire("ui_prompt_start", { type: "ui_prompt_start", kind: "custom" }, ctx.value);
	assert.equal((await h.call("activity_list", { source: "ui" })).total, 0, "idle overlays are not attention events");
	await h.fire("ui_prompt_end", { type: "ui_prompt_end" }, ctx.value);
	await h.fire("agent_start", { type: "agent_start" }, ctx.value);
	await h.fire("ui_prompt_start", {
		type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm", title: "rm -rf /secret",
	}, ctx.value);
	const raw = await h.call("activity_list", {});
	assert.equal(raw.total, 5);
	const ui = raw.entries.find((entry: { source: string }) => entry.source === "ui");
	assert.deepEqual(ui, { source: "ui", id: "prompt", label: "Waiting for user", state: "waiting", detail: "confirm" });
	const agent = raw.entries.find((entry: { source: string }) => entry.source === "agent");
	assert.deepEqual(agent, { source: "agent", id: "main", label: "Pi agent working", state: "running" });
	assert.doesNotMatch(JSON.stringify(raw), /rm -rf|\/secret/);

	await h.fire("ui_prompt_end", { type: "ui_prompt_end" }, ctx.value);
	await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx.value);
	list = await h.call("activity_list", {});
	assert.ok(!list.entries.some((entry: { source: string }) => entry.source === "ui"));
	assert.deepEqual(list.entries.find((entry: { source: string }) => entry.source === "agent"), {
		source: "agent", id: "main", label: "Pi agent idle", state: "done",
	});

	await h.fire("session_tree", { type: "session_tree", oldLeafId: "left", newLeafId: "right" }, ctx.value);
	assert.equal((await h.call("activity_list", {})).total, 0);
	publishActivity(h.pi, { source: "goal", id: "g", label: "Goal", state: "running" });
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	assert.equal((await h.call("activity_list", {})).total, 0);
	publishActivity(h.pi, { source: "goal", id: "g", label: "Goal", state: "running" });
	await h.fire("session_tree", { type: "session_tree", oldLeafId: "x", newLeafId: "y" }, ctx.value);
	assert.equal((await h.call("activity_list", {})).total, 0);
	await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.value);
	assert.equal((await h.call("activity_list", {})).total, 0);
	publishActivity(h.pi, { source: "plan", id: "p", label: "Plan", state: "done" });
	assert.equal((await h.call("activity_list", {})).total, 0);

	// The next session reattaches the listener; Pi normally creates a fresh runtime here.
	await h.fire("session_start", { type: "session_start", reason: "resume" }, ctx.value);
	publishActivity(h.pi, { source: "plan", id: "p", label: "Plan", state: "done" });
	assert.deepEqual((await h.call("activity_list", {})).entries, [{ source: "plan", id: "p", label: "Plan", state: "done" }]);
});

test("Tasks and Activity converge on the selected branch in either listener order", async t => {
	noWorker(t);
	for (const tasksFirst of [true, false]) {
		const h = host();
		tasks(h.pi);
		if (tasksFirst) h.handlers.get("session_tree")!.reverse();
		const sm = SessionManager.inMemory();
		const ctx = context().value;
		Object.assign(ctx, { sessionManager: sm });
		Object.assign(ctx.ui, { setStatus() {} });
		const root = sm.appendCustomEntry("root", {});
		const id = sm.appendCustomEntry("tasks", { version: 1, action: "create", task: {
			id: "t1", title: "private", status: "pending", dependencies: [],
		} });
		sm.branch(root);
		await h.fire("session_start", {}, ctx);
		for (const newLeafId of [id, root, id]) {
			sm.branch(newLeafId);
			await h.fire("session_tree", { newLeafId }, ctx);
			const list = await h.call("activity_list", { source: "tasks" });
			assert.equal(list.total, newLeafId === id ? 1 : 0);
			assert.doesNotMatch(JSON.stringify(list), /private/);
		}
		await h.fire("session_shutdown", {}, ctx);
	}
});

test("activity_list filters, bounds results and stays out of workers", async t => {
	noWorker(t);
	const h = host();
	const ctx = context();
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	const schema = h.tools.get("activity_list")!.parameters as { additionalProperties?: boolean; properties: Record<string, unknown> };
	assert.equal(schema.additionalProperties, false);
	assert.deepEqual(Object.keys(schema.properties).sort(), ["limit", "source"]);
	for (let i = 0; i < 30; i++) {
		publishActivity(h.pi, { source: i % 2 ? "tasks" : "jobs", id: `id-${i}`, label: `Item ${i}`, state: i % 5 ? "running" : "waiting" });
	}
	const latest = await h.call("activity_list", { limit: 5 });
	assert.equal(latest.total, 30);
	assert.equal(latest.truncated, true);
	assert.deepEqual(latest.entries.map((entry: { id: string }) => entry.id), ["id-29", "id-28", "id-27", "id-26", "id-25"]);
	const tasks = await h.call("activity_list", { source: "tasks" });
	assert.equal(tasks.total, 15);
	assert.ok(tasks.entries.every((entry: { source: string }) => entry.source === "tasks"));
	assert.equal(tasks.entries.length, 15);
	assert.equal(tasks.truncated, false);
	assert.deepEqual((await h.call("activity_list", { source: "missing" })), { total: 0, entries: [], truncated: false });

	const old = process.env.PI_AGENT_ROLE;
	process.env.PI_AGENT_ROLE = "worker";
	t.after(() => { if (old === undefined) delete process.env.PI_AGENT_ROLE; else process.env.PI_AGENT_ROLE = old; });
	const worker = host();
	assert.equal(worker.commands.size, 0);
	assert.equal(worker.tools.size, 0);
	assert.equal(worker.flags.size, 0);
	assert.equal(worker.handlers.size, 0);
	assert.equal(worker.subscriptions.size, 0);
});

test("notification transitions coalesce into one private in-app toast without waking the model", async t => {
	noWorker(t);
	const h = host({ notifyDelayMs: 8 });
	const ctx = context();
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);

	publishActivity(h.pi, { source: "jobs", id: "j1", label: "Build", state: "running" });
	publishActivity(h.pi, { source: "jobs", id: "watched", label: "Notified", state: "failed", notified: true });
	await delay(15);
	assert.equal(ctx.notices.length, 0);
	publishActivity(h.pi, { source: "tasks", id: "t1", label: "Review", state: "waiting" });
	publishActivity(h.pi, { source: "jobs", id: "j2", label: "Deploy", state: "failed", detail: "rm -rf /secret --token x" });
	publishActivity(h.pi, { source: "goal", id: "g1", label: "Verify", state: "waiting" });
	// t1 resolves before the coalescing window closes and is dropped.
	publishActivity(h.pi, { source: "tasks", id: "t1", label: "Review", state: "done" });
	await delay(25);
	assert.equal(ctx.notices.length, 1);
	assert.equal(ctx.notices[0].type, "error");
	assert.match(ctx.notices[0].message, /^2 activities need attention:/);
	assert.match(ctx.notices[0].message, /jobs: Deploy failed/);
	assert.match(ctx.notices[0].message, /goal: Verify needs action/);
	assert.doesNotMatch(ctx.notices[0].message, /tasks: Review|rm -rf|\/secret|token/);
	assert.deepEqual(h.wakes, { sendMessage: 0, sendUserMessage: 0, input: 0 });
	assert.deepEqual(ctx.calls, { select: 0, confirm: 0, input: 0, custom: 0, editor: 0 });

	publishActivity(h.pi, { source: "tasks", id: "t2", label: "Approve", state: "waiting" });
	await delay(25);
	assert.equal(ctx.notices.length, 2);
	assert.deepEqual(ctx.notices[1], { message: "tasks: Approve needs action", type: "warning" });
	publishActivity(h.pi, { source: "tasks", id: "t2", label: "Approve", state: "waiting" });
	await delay(25);
	assert.equal(ctx.notices.length, 2);

	// Removed/resolved items and reset drop pending notices; no stale toast after tree reset.
	publishActivity(h.pi, { source: "tasks", id: "t3", label: "Late", state: "failed" });
	await h.fire("session_tree", { type: "session_tree", oldLeafId: "a", newLeafId: "b" }, ctx.value);
	await delay(25);
	assert.equal(ctx.notices.length, 2);

	// Non-interactive contexts keep the activity list but send no in-app toast.
	const print = context();
	(print.value as { mode: string }).mode = "print";
	(print.value as { hasUI: boolean }).hasUI = false;
	await h.fire("session_start", { type: "session_start", reason: "new" }, print.value);
	publishActivity(h.pi, { source: "jobs", id: "j3", label: "Quiet", state: "failed" });
	await delay(25);
	assert.equal(print.notices.length, 0);
});

test("self-notified updates and resolutions cancel pending attention toasts", async t => {
	noWorker(t);
	const h = host({ notifyDelayMs: 8 });
	const ctx = context();
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	for (const id of ["a", "b", "c"]) {
		publishActivity(h.pi, { source: "tasks", id, label: "Approve " + id, state: "waiting" });
	}
	// A publisher's own notice must drop pending local toasts even when its update
	// resolves, removes or leaves the stored metadata unchanged.
	publishActivity(h.pi, { source: "tasks", id: "a", label: "Approve a", state: "waiting", notified: true });
	publishActivity(h.pi, { source: "tasks", id: "b", label: "Approve b", state: "done", notified: true });
	publishActivity(h.pi, { source: "tasks", id: "c", label: "Approve c", state: "removed", notified: true });
	await delay(25);
	assert.equal(ctx.notices.length, 0);
	publishActivity(h.pi, { source: "tasks", id: "d", label: "Still waiting", state: "failed" });
	await delay(25);
	assert.deepEqual(ctx.notices.at(-1), { message: "tasks: Still waiting failed", type: "error" });
});

test("activity command opens a live overlay filtered by source and validates input", async t => {
	noWorker(t);
	const h = host();
	const notices = context().notices;
	const ctx = context(notices);
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	publishActivity(h.pi, { source: "tasks", id: "t1", label: "Task one", state: "running" });
	publishActivity(h.pi, { source: "jobs", id: "j1", label: "Job one", state: "failed" });

	const command = h.commands.get("activity")!;
	assert.deepEqual(command.getArgumentCompletions?.("ta"), [{ value: "tasks", label: "tasks" }]);
	assert.equal(command.getArgumentCompletions?.("tasks"), null);

	let opened: { component: { render(width: number): string[]; handleInput(data: string): void; dispose(): void }; options: { overlay?: boolean; overlayOptions?: { width?: number } } } | undefined;
	const theme = (await import("../../../test-utils/tui.ts")).theme;
	const overlayContext = {
		mode: "tui", hasUI: true,
		ui: {
			notify(message: string, type?: string) { notices.push({ message, type }); },
			custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => { render(width: number): string[]; handleInput(data: string): void; dispose(): void }, options: { overlay?: boolean; overlayOptions?: { width?: number } }) => {
				const component = factory({ terminal: { rows: 20 }, requestRender() {} }, theme, { matches: (data: string, binding: string) => data === binding }, () => {});
				opened = { component, options };
				return undefined;
			},
		},
	} as never;
	await command.handler("tasks", overlayContext);
	assert.ok(opened);
	assert.equal(opened.options.overlay, true);
	assert.equal(opened.options.overlayOptions?.width, 96);
	let lines = opened.component.render(60).join("\n");
	assert.match(lines, /Activity · tasks · 1/);
	assert.match(lines, /Task one/);
	assert.doesNotMatch(lines, /Job one/);
	opened.component.handleInput("f");
	lines = opened.component.render(60).join("\n");
	assert.match(lines, /Activity · 2/);
	opened.component.handleInput("f");
	lines = opened.component.render(60).join("\n");
	assert.match(lines, /Activity · jobs · 1/);
	opened.component.dispose();

	opened = undefined;
	await command.handler("Bad Source", overlayContext);
	assert.deepEqual(notices.at(-1), { message: "Usage: /activity [source]", type: "warning" });
	assert.equal(opened, undefined);
});
