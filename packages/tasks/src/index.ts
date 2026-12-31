import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { branchScope, choices, onOff, offerActivitySnapshot, offerSettings, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { offerActivityPanel, publishActivity, type Activity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { offerTasks } from "@nothankyouzzz/pi-contracts/tasks";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { report, taskListText } from "./format.ts";
import {
	ENTRY_TYPE, FILTERS, STATUSES, emptyState, errorMessage, isBlocked, parseFilter,
	progress, restoreState, taskMap, taskView, writeTasks,
	type Mutation, type Task, type TaskFilter, type TaskStatus,
} from "./model.ts";
import { createTasksPanel, type TasksPanelControls } from "./panel.ts";
import { taskAccess } from "./sharing.ts";

const name = Type.String({ minLength: 1, maxLength: 200 });
const fields = {
	name,
	status: Type.Optional(Type.Unsafe<TaskStatus>({ type: "string", enum: [...STATUSES] })),
	owner: Type.Optional(Type.String({ maxLength: 80 })),
	notes: Type.Optional(Type.String({ maxLength: 4000 })),
	dependencies: Type.Optional(Type.Array(name, { maxItems: 100, description: "Final names of tasks that must complete first." })),
};
const strict = { additionalProperties: false };
const writeParameters = Type.Object({
	add: Type.Optional(Type.Array(Type.Object(fields, strict), { maxItems: 100 })),
	update: Type.Optional(Type.Array(Type.Object({ ...fields, rename: Type.Optional(name) }, strict), { maxItems: 100 })),
	remove: Type.Optional(Type.Array(name, { maxItems: 100 })),
}, strict);
const listParameters = Type.Object({
	name: Type.Optional(name),
	offset: Type.Optional(Type.Integer({ minimum: 0 })),
}, strict);

const outputSchema = Type.Object({
	tasks: Type.Array(Type.Object({
		name, status: fields.status, owner: fields.owner, blocked: Type.Boolean(), notes: fields.notes,
		dependencies: fields.dependencies, dependents: Type.Optional(Type.Array(name)),
	})),
	progress: Type.Object({ total: Type.Integer(), completed: Type.Integer(), pending: Type.Integer(),
		inProgress: Type.Integer(), blocked: Type.Integer() }),
	nextOffset: Type.Optional(Type.Integer()),
});

function statusText(tasks: readonly Task[], graph: ReadonlyMap<string, Task>): string | undefined {
	const p = progress(tasks, graph);
	if (!p.total) return undefined;
	const parts = [`${p.completed}/${p.total} done`];
	if (p.inProgress) parts.push(`${p.inProgress} active`);
	if (p.blocked) parts.push(`${p.blocked} blocked`);
	return parts.join(" · ");
}

function activityFor(task: Task, byId: ReadonlyMap<string, Task>): Activity {
	// Pending work is not a request for user attention.
	const state: Activity["state"] = task.status === "completed" ? "done" :
		task.status === "in_progress" ? "running" : "pending";
	const detail = task.status === "completed" ? "completed"
		: task.status === "in_progress" ? "in progress"
			: isBlocked(task, byId) ? "blocked" : "ready";
	return { source: "tasks", id: task.id, label: `Task ${task.id}`, state, detail };
}

export default function tasks(pi: ExtensionAPI) {
	// Workers receive no task tools, no task command and no task UI state.
	if (isWorker()) return;

	let state = emptyState();
	// Validate and preserve the retired v1 key for old profiles. It has no UI or runtime effect.
	const prefs = choices("tasks", { archive: onOff, view: ["all", "pending", "in_progress", "completed", "blocked", "archived"] });
	offerSettings(pi, { id: "tasks", category: "workers", items: () => [
		prefs.item("view", "Task panel opens to", "Default /tasks view. Does not change the active plan."),
	] });
	let loaded = false;
	let stopped = false;
	let currentCtx: ExtensionContext | undefined;
	let withdrawAccess: (() => void) | undefined;
	const lastActivity = new Map<string, Activity>();
	let activityLeaf: string | null | undefined;
	offerActivitySnapshot(pi, "tasks", leaf => !stopped && leaf === activityLeaf ? [...lastActivity.values()] : []);
	let lastSlot: string | undefined;

	const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && !isWorker();

	function revokeAccess() {
		withdrawAccess?.();
		withdrawAccess = undefined;
	}

	function offerAccess() {
		if (withdrawAccess) return;
		const lifetime = branch();
		const check = () => {
			if (lifetime.aborted) throw new Error("Task access was revoked after the branch changed. Ask the coordinator for current task names.");
			if (!currentCtx || stopped) throw new Error("Tasks are not active in this session.");
		};
		withdrawAccess = offerTasks(pi, taskAccess(
			() => {
				check();
				return state;
			},
			change => {
				check();
				commit(currentCtx!, change);
			},
		));
	}

	function load(ctx: ExtensionContext) {
		state = restoreState(ctx.sessionManager.getBranch());
		loaded = true;
		currentCtx = ctx;
		offerAccess();
	}

	function ensureActive(ctx: ExtensionContext) {
		if (stopped) throw new Error("Tasks are not active in this session.");
		if (!loaded) load(ctx);
		currentCtx = ctx;
	}

	function syncActivity(ctx: ExtensionContext, current: readonly Task[], byId: ReadonlyMap<string, Task>) {
		activityLeaf = ctx.sessionManager.getLeafId?.();
		const desired = new Map(current.map(task => [task.id, activityFor(task, byId)]));
		for (const [id, previous] of [...lastActivity]) {
			if (desired.has(id)) continue;
			publishActivity(pi, { source: "tasks", id, label: previous.label, state: "removed" });
			lastActivity.delete(id);
		}
		for (const [id, next] of desired) {
			const previous = lastActivity.get(id);
			if (previous && previous.state === next.state && previous.label === next.label && previous.detail === next.detail) continue;
			publishActivity(pi, next);
			lastActivity.set(id, next);
		}
	}

	function refreshDisplay(ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		const current = taskView(state), byId = taskMap(state.tasks);
		const text = statusText(current, byId);
		if (text !== lastSlot) {
			statusline.publish(ctx, "tasks", text);
			lastSlot = text;
		}
		syncActivity(ctx, current, byId);
	}

	function commit(ctx: ExtensionContext, mutation: Mutation) {
		if (!mutation.entry) return;
		pi.appendEntry(ENTRY_TYPE, mutation.entry);
		state = mutation.state;
		refreshDisplay(ctx);
	}

	const branch = branchScope(pi, (ctx, reason) => {
		revokeAccess();
		loaded = false;
		stopped = reason === "shutdown";
		if (stopped) {
			currentCtx = undefined;
			if (interactive(ctx)) {
				syncActivity(ctx, [], new Map());
				if (lastSlot !== undefined) statusline.publish(ctx, "tasks", undefined);
			}
			lastSlot = undefined;
			state = emptyState();
		}
		lastActivity.clear();
		if (!stopped) {
			load(ctx);
			refreshDisplay(ctx);
		}
	});

	// Compaction replays state but does not revoke a worker's branch grant.
	pi.on("session_compact", (_event, ctx) => {
		if (stopped) return;
		load(ctx);
		refreshDisplay(ctx);
	});

	pi.registerTool({
		name: "task_write", label: "Edit work plan",
		description: "Atomically add, update or remove tasks by unique name in the current batch. New tasks default to pending. Use original names for updates, final names for dependencies. Empty owner, notes or dependencies clears the field. Returns the current plan; an all-complete or empty batch closes automatically.",
		promptSnippet: "Create or revise the current plan in one batch",
		promptGuidelines: ["Use task_write to submit a plan at once, then change only affected tasks as work progresses. It never starts jobs."],
		parameters: writeParameters, outputSchema, executionMode: "sequential",
		async execute(_id, input, signal, _update, ctx) {
			signal?.throwIfAborted();
			ensureActive(ctx);
			if (!Value.Check(writeParameters, input)) throw new Error("Invalid task patch. Use add, update and remove with task names.");
			const mutation = writeTasks(state, input);
			commit(ctx, mutation);
			return report(state, undefined, 0, mutation.closed);
		},
	});

	pi.registerTool({
		name: "task_list", label: "Current work plan",
		description: "Read the current batch (50 tasks per page) or give a name for notes and dependencies.",
		promptSnippet: "Read the current plan or one task by name",
		parameters: listParameters, outputSchema, executionMode: "sequential",
		async execute(_id, input, _signal, _update, ctx) {
			ensureActive(ctx);
			if (!Value.Check(listParameters, input)) throw new Error("Use a task name or a non-negative offset.");
			return report(state, input.name, input.offset);
		},
	});

	function output(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error") {
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
		else process.stderr.write(text + "\n");
	}

	async function openPanel(ctx: ExtensionCommandContext, filter: TaskFilter, id?: string, archived = false) {
		const lifetime = branch();
		await ctx.ui.custom<void>((tui, theme, keys, done) => {
			const controls: TasksPanelControls = {
				theme,
				keys,
				height: () => Math.max(1, Math.min(24, tui.terminal.rows - 2)),
				redraw: () => tui.requestRender(),
				close: done,
				tasks: () => !lifetime.aborted ? state.tasks : [],
				archives: () => !lifetime.aborted ? state.archived : new Map(),
				updateStatus(id: string, status: TaskStatus) {
					try {
						if (lifetime.aborted) return { ok: false, message: "Branch changed. Reopen /tasks." };
						const task = taskView(state).find(item => item.id === id);
						if (!task) throw new Error("Task no longer active.");
						const mutation = writeTasks(state, { update: [{ name: task.title, status }] });
						commit(ctx, mutation);
						return { ok: true };
					} catch (error) {
						return { ok: false, message: plainLine(errorMessage(error)) };
					}
				},
			};
			return createTasksPanel(controls, filter, id, archived);
		}, { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
	}

	offerActivityPanel(pi, "tasks", (ctx, id) => openPanel(ctx, "all", id));
	pi.registerCommand("tasks", {
		description: "Current tasks · /tasks archived · /tasks add <name>",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			const commands = [...FILTERS, "archived", "add "];
			if (commands.includes(value)) return null;
			const matches = commands.filter(filter => filter.startsWith(value));
			return matches.length ? matches.map(filter => ({ value: filter, label: filter })) : null;
		},
		async handler(args, ctx) {
			if (/^add(?:\s|$)/.test(args.trim())) {
				try {
					ensureActive(ctx);
					const change = writeTasks(state, { add: [{ name: args.trim().slice(3).trim() }] });
					commit(ctx, change);
					output(ctx, "Added " + change.entry!.add[0].title, "info");
				} catch (error) { output(ctx, plainLine(errorMessage(error)), "warning"); }
				return;
			}
			const view = args.trim() || prefs.get("view");
			const archived = view === "archived";
			const filter = archived ? "all" : parseFilter(view);
			if (!filter) {
				output(ctx, "Usage: /tasks [all|pending|in_progress|completed|blocked|archived|add <name>]", "warning");
				return;
			}
			try {
				ensureActive(ctx);
			} catch (error) {
				output(ctx, plainLine(errorMessage(error)), "error");
				return;
			}
			if (interactive(ctx) && ctx.hasUI) {
				await openPanel(ctx, filter, undefined, archived);
				return;
			}
			const visible = taskView(state, archived);
			output(ctx, archived && !visible.length ? "No archived tasks." : taskListText(visible, filter, state.tasks), "info");
		},
	});
}
