import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { offerActivityPanel, publishActivity, type Activity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { offerTasks } from "@nothankyouzzz/pi-contracts/tasks";
import { Type } from "typebox";
import { taskGetText, taskListText, taskPageText } from "./format.ts";
import {
	ENTRY_TYPE, FILTERS, createTask, emptyState, errorMessage, getTask, isBlocked, isStatus, parseFilter,
	progress, restoreState, taskDetails, taskMap, updateTask,
	type Mutation, type Task, type TaskFilter, type TaskPatch, type TaskStatus,
} from "./model.ts";
import { createTasksPanel, type TasksPanelControls } from "./panel.ts";
import { taskAccess } from "./sharing.ts";

function StringEnum<const T extends string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

const statusSchema = StringEnum(["pending", "in_progress", "completed"]);
const dependenciesSchema = Type.Array(Type.String({ minLength: 1 }), {
	maxItems: 100,
	description: "Task IDs that must be completed before this task can start or finish.",
});
const titleSchema = Type.String({ minLength: 1, maxLength: 200, description: "Short task title." });
const ownerSchema = Type.Optional(Type.String({ maxLength: 80, description: "Who owns the task. Empty string clears it in task_update." }));
const notesSchema = Type.Optional(Type.String({ maxLength: 4000, description: "Free-form notes. Empty string clears them in task_update." }));

const createParameters = Type.Object({
	title: titleSchema,
	status: Type.Optional(statusSchema),
	owner: ownerSchema,
	notes: notesSchema,
	dependencies: Type.Optional(dependenciesSchema),
}, { additionalProperties: false });

const listParameters = Type.Object({
	status: Type.Optional(statusSchema),
	owner: Type.Optional(Type.String({ description: "Case-insensitive owner filter." })),
	blocked: Type.Optional(Type.Boolean({ description: "true only blocked incomplete tasks; false non-blocked tasks." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Maximum matching tasks to return (default 20, max 50)." })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Number of matching tasks to skip (default 0)." })),
}, { additionalProperties: false });

const getParameters = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64, description: "Task ID such as t1." }),
}, { additionalProperties: false });

const updateParameters = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64, description: "Task ID such as t1." }),
	title: Type.Optional(titleSchema),
	status: Type.Optional(statusSchema),
	owner: ownerSchema,
	notes: notesSchema,
	dependencies: Type.Optional(dependenciesSchema),
}, { additionalProperties: false });

function statusText(tasks: readonly Task[]): string | undefined {
	const p = progress(tasks);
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
	let loaded = false;
	let stopped = false;
	let currentCtx: ExtensionContext | undefined;
	let withdrawAccess: (() => void) | undefined;
	let accessEpoch = 0;
	const lastActivity = new Map<string, Activity>();
	let lastSlot: string | undefined;

	const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && !isWorker();

	function revokeAccess() {
		accessEpoch++;
		withdrawAccess?.();
		withdrawAccess = undefined;
	}

	function offerAccess() {
		if (withdrawAccess) return;
		const epoch = accessEpoch;
		const check = () => {
			if (epoch !== accessEpoch) throw new Error("Task access was revoked after the branch changed. Ask the coordinator for current task IDs.");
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

	function syncActivity(ctx: ExtensionContext, current: readonly Task[]) {
		if (!interactive(ctx)) return;
		const byId = taskMap(current);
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

	function publishStatus(ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		const text = statusText(state.tasks);
		if (text === lastSlot) return;
		statusline.publish(ctx, "tasks", text);
		lastSlot = text;
	}

	function refreshDisplay(ctx: ExtensionContext) {
		publishStatus(ctx);
		syncActivity(ctx, state.tasks);
	}

	function commit(ctx: ExtensionContext, mutation: Mutation) {
		if (!mutation.changed || !mutation.entry) return;
		pi.appendEntry(ENTRY_TYPE, mutation.entry);
		state = mutation.state;
		refreshDisplay(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		revokeAccess();
		stopped = false;
		loaded = false;
		// A replacement consumer has an empty live store; republish this branch.
		lastActivity.clear();
		load(ctx);
		refreshDisplay(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		if (stopped) return;
		revokeAccess();
		loaded = false;
		// Activity consumers reset on /tree; republish the new active branch.
		lastActivity.clear();
		load(ctx);
		refreshDisplay(ctx);
	});

	// Compaction keeps task entries and live access on the same branch.
	pi.on("session_compact", (_event, ctx) => {
		if (stopped) return;
		loaded = false;
		load(ctx);
		refreshDisplay(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		revokeAccess();
		currentCtx = undefined;
		syncActivity(ctx, []);
		lastActivity.clear();
		if (interactive(ctx) && lastSlot !== undefined) {
			statusline.publish(ctx, "tasks", undefined);
			lastSlot = undefined;
		}
		state = emptyState();
		loaded = false;
		stopped = true;
	});

	pi.registerTool({
		name: "task_create",
		label: "Create task",
		description: "Create a task in the local coordinator checklist. Status defaults to pending. Dependencies must be existing task IDs; unknown IDs and dependency cycles are rejected.",
		promptSnippet: "Create a task in the session checklist",
		promptGuidelines: [
			"Use task_create to add follow-up work to the local coordinator checklist; it never starts work by itself.",
			"Use task_create dependencies to record blockers, and complete blockers before starting dependent tasks.",
		],
		parameters: createParameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (isWorker()) throw new Error("Only the coordinator can change tasks.");
			if (signal?.aborted) throw new Error("Task creation cancelled.");
			ensureActive(ctx);
			const mutation = createTask(state, params);
			commit(ctx, mutation);
			return {
				content: [{ type: "text", text: `Created ${mutation.task.id}.\n${taskGetText(mutation.task, state.tasks)}` }],
				details: { task: taskDetails(mutation.task, state.tasks), progress: progress(state.tasks) },
			};
		},
	});

	pi.registerTool({
		name: "task_list",
		label: "List tasks",
		description: "List tasks on the active session branch. Optionally filter by status, owner or blocked state. Returns up to `limit` tasks (default 20, max 50) from `offset`; pagination details and a next offset are included when more match. Use task_get for one task's full details.",
		promptSnippet: "List tasks with optional filters",
		promptGuidelines: [
			"Use task_list or task_get to inspect the current task checklist before changing it.",
		],
		parameters: listParameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			ensureActive(ctx);
			const input = ((params ?? {}) as unknown as Record<string, unknown>);
			let filtered: Task[] = state.tasks;
			const scope: string[] = [];
			if (input.status !== undefined) {
				if (!isStatus(input.status)) {
					throw new Error(`Invalid status "${String(input.status)}". Use pending, in_progress or completed.`);
				}
				const status = input.status;
				filtered = filtered.filter(task => task.status === status);
				scope.push(`status ${status}`);
			}
			if (input.owner !== undefined) {
				if (typeof input.owner !== "string") throw new Error("owner filter must be a string.");
				const owner = plainLine(input.owner);
				if (!owner) throw new Error("owner filter must not be blank.");
				const wanted = owner.toLowerCase();
				filtered = filtered.filter(task => (task.owner ?? "").toLowerCase() === wanted);
				scope.push(`owner ${owner}`);
			}
			if (input.blocked !== undefined) {
				if (typeof input.blocked !== "boolean") throw new Error("blocked filter must be a boolean.");
				const byId = taskMap(state.tasks);
				const wantBlocked = input.blocked;
				filtered = filtered.filter(task => isBlocked(task, byId) === wantBlocked);
				scope.push(wantBlocked ? "blocked" : "not blocked");
			}
			const limit = input.limit === undefined ? 20 : input.limit;
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
				throw new Error("limit must be an integer from 1 to 50.");
			}
			const offset = input.offset === undefined ? 0 : input.offset;
			if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
				throw new Error("offset must be a non-negative integer.");
			}
			const page = filtered.slice(offset, offset + limit);
			const byId = taskMap(state.tasks);
			const summaries = page.map(task => ({
				id: task.id,
				title: task.title,
				status: task.status,
				...(task.owner ? { owner: task.owner } : {}),
				blocked: isBlocked(task, byId),
				blockedBy: task.dependencies.filter(id => byId.get(id)?.status !== "completed"),
			}));
			const nextOffset = offset + page.length < filtered.length ? offset + page.length : undefined;
			const text = taskPageText(state.tasks, filtered, scope.join(" · "), offset, limit);
			return {
				content: [{ type: "text", text }],
				details: {
					tasks: summaries,
					progress: progress(state.tasks),
					filters: {
						...(input.status !== undefined ? { status: input.status } : {}),
						...(input.owner !== undefined ? { owner: input.owner } : {}),
						...(input.blocked !== undefined ? { blocked: input.blocked } : {}),
					},
					pagination: {
						total: state.tasks.length,
						matched: filtered.length,
						offset,
						limit,
						returned: page.length,
						truncated: offset > 0 || nextOffset !== undefined,
						...(nextOffset !== undefined ? { nextOffset } : {}),
					},
				},
			};
		},
	});

	pi.registerTool({
		name: "task_get",
		label: "Get task",
		description: "Read one task's title, status, owner, dependencies with statuses, dependents and notes.",
		promptSnippet: "Read task details, blockers and notes",
		parameters: getParameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			ensureActive(ctx);
			const input = (params ?? undefined) as unknown as { id?: unknown } | undefined;
			const task = getTask(state, input?.id);
			return {
				content: [{ type: "text", text: taskGetText(task, state.tasks) }],
				details: { task: taskDetails(task, state.tasks), progress: progress(state.tasks) },
			};
		},
	});

	pi.registerTool({
		name: "task_update",
		label: "Update task",
		description: "Update a task's title, status, owner, notes or dependencies. Empty owner or notes clears it; empty dependencies clears blockers. Starting or completing a task requires its dependencies to be completed; cycles and reopening a blocker of active or completed work are rejected.",
		promptSnippet: "Update task status, owner, notes or dependencies",
		promptGuidelines: [
			"Use task_update to move a task through pending, in_progress and completed as the work actually changes.",
		],
		parameters: updateParameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (isWorker()) throw new Error("Only the coordinator can change tasks.");
			if (signal?.aborted) throw new Error("Task update cancelled.");
			ensureActive(ctx);
			const input = (params ?? undefined) as unknown as ({ id?: unknown } & Record<string, unknown>) | undefined;
			if (!input || typeof input !== "object") throw new Error("Task update is required.");
			const mutation = updateTask(state, input.id, input as TaskPatch);
			commit(ctx, mutation);
			const prefix = mutation.changed ? `Updated ${mutation.task.id}.` : `${mutation.task.id} unchanged.`;
			return {
				content: [{ type: "text", text: `${prefix}\n${taskGetText(mutation.task, state.tasks)}` }],
				details: { task: taskDetails(mutation.task, state.tasks), progress: progress(state.tasks), changed: mutation.changed },
			};
		},
	});

	function output(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error") {
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
		else process.stderr.write(text + "\n");
	}

	async function openPanel(ctx: ExtensionCommandContext, filter: TaskFilter, id?: string) {
		await ctx.ui.custom<void>((tui, theme, keys, done) => {
			const controls: TasksPanelControls = {
				theme,
				keys,
				height: () => Math.max(1, Math.min(24, tui.terminal.rows - 2)),
				redraw: () => tui.requestRender(),
				close: done,
				tasks: () => state.tasks,
				updateStatus(id: string, status: TaskStatus) {
					try {
						const mutation = updateTask(state, id, { status });
						commit(ctx, mutation);
						return { ok: true };
					} catch (error) {
						return { ok: false, message: plainLine(errorMessage(error)) };
					}
				},
			};
			return createTasksPanel(controls, filter, id);
		}, { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
	}

	offerActivityPanel(pi, "tasks", (ctx, id) => openPanel(ctx, "all", id));
	pi.registerCommand("tasks", {
		description: "Show the task checklist or add an item (/tasks [filter] · /tasks add <title>)",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			if ((FILTERS as readonly string[]).includes(value)) return null;
			const matches = FILTERS.filter(filter => filter.startsWith(value));
			return matches.length ? matches.map(filter => ({ value: filter, label: filter })) : null;
		},
		async handler(args, ctx) {
			if (/^add(?:\s|$)/.test(args.trim())) {
				try {
					ensureActive(ctx);
					const change = createTask(state, { title: args.trim().slice(3).trim() });
					commit(ctx, change);
					output(ctx, "Added " + change.task.id + " · " + change.task.title, "info");
				} catch (error) { output(ctx, plainLine(errorMessage(error)), "warning"); }
				return;
			}
			const filter = parseFilter(args);
			if (!filter) {
				output(ctx, "Usage: /tasks [all|pending|in_progress|completed|blocked]", "warning");
				return;
			}
			try {
				ensureActive(ctx);
			} catch (error) {
				output(ctx, plainLine(errorMessage(error)), "error");
				return;
			}
			if (interactive(ctx) && ctx.hasUI) {
				await openPanel(ctx, filter);
				return;
			}
			output(ctx, taskListText(state.tasks, filter), "info");
		},
	});
}
