import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";

export const ENTRY_TYPE = "tasks";

export const STATUSES = ["pending", "in_progress", "completed"] as const;
export type TaskStatus = (typeof STATUSES)[number];

export const FILTERS = ["all", "pending", "in_progress", "completed", "blocked"] as const;
export type TaskFilter = (typeof FILTERS)[number];

export const FILTER_LABELS: Record<TaskFilter, string> = {
	all: "All",
	pending: "Pending",
	in_progress: "In progress",
	completed: "Completed",
	blocked: "Blocked",
};

export interface Task {
	id: string;
	title: string;
	status: TaskStatus;
	owner?: string;
	dependencies: string[];
	notes?: string;
}

export interface TaskState {
	tasks: Task[];
	nextId: number;
	archived: ReadonlyMap<string, number>;
	batch: number;
	autoArchive?: boolean;
}

export interface TaskPatch {
	title?: string;
	status?: TaskStatus;
	owner?: string;
	notes?: string;
	dependencies?: readonly string[];
}

export interface CreateInput {
	title: string;
	status?: TaskStatus;
	owner?: string;
	notes?: string;
	dependencies?: readonly string[];
}

export type TaskEntry =
	| { version: 1; action: "create" | "update"; task: Task; keepOpen?: true }
	| { version: 1; action: "remove"; id: string }
	| { version: 1; action: "archive" };

export interface Mutation {
	state: TaskState;
	task: Task;
	entry?: TaskEntry;
	changed: boolean;
}

export interface Progress {
	total: number;
	completed: number;
	inProgress: number;
	pending: number;
	blocked: number;
}

export interface TaskDetails extends Task {
	blocked: boolean;
	blockedBy: string[];
	dependents: string[];
}

const TITLE_LIMIT = 200;
const OWNER_LIMIT = 80;
const NOTES_LIMIT = 4000;
const DEPENDENCY_LIMIT = 100;

export function emptyState(): TaskState {
	return { tasks: [], nextId: 1, archived: new Map(), batch: 1 };
}

export function taskView(state: Pick<TaskState, "archived"> & { tasks: readonly Task[] }, archived = false): Task[] {
	const items = state.tasks.filter(task => state.archived.has(task.id) === archived);
	if (archived) items.sort((a, b) => state.archived.get(b.id)! - state.archived.get(a.id)!);
	return items;
}

// Batches are a view over the branch log, not a second copy of the graph.
// Replay the same boundaries even for sessions written before archives existed.
export function fold(state: TaskState, manual = false): TaskState {
	if (!manual && state.tasks.some(task => task.status !== "completed")) return state;
	const completed = state.tasks.filter(task => task.status === "completed" && !state.archived.has(task.id));
	if (!completed.length) return state;
	const archived = new Map(state.archived);
	for (const task of completed) archived.set(task.id, state.batch);
	return { ...state, archived, batch: state.batch + 1 };
}

function reconcile(state: TaskState, id: string, completed: boolean): TaskState {
	if (completed) return state.autoArchive === false ? state : fold(state);
	if (!state.archived.has(id)) return state;
	const archived = new Map(state.archived);
	archived.delete(id);
	return { ...state, archived };
}

export function isStatus(value: unknown): value is TaskStatus {
	return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

export function isFilter(value: unknown): value is TaskFilter {
	return typeof value === "string" && (FILTERS as readonly string[]).includes(value);
}

export function parseFilter(value: string): TaskFilter | undefined {
	const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (!normalized) return "all";
	if (normalized === "done") return "completed";
	if (normalized === "active") return "in_progress";
	return isFilter(normalized) ? normalized : undefined;
}

function collapseLine(value: string): string {
	return plainLine(value).replace(/\s+/g, " ").trim();
}

function cleanTitle(value: unknown): string {
	if (typeof value !== "string") throw new Error("title must be a string.");
	const title = collapseLine(value);
	if (!title) throw new Error("title must not be blank.");
	if (title.length > TITLE_LIMIT) throw new Error(`title must be at most ${TITLE_LIMIT} characters.`);
	return title;
}

function cleanOwner(value: unknown): string | undefined {
	if (typeof value !== "string") throw new Error("owner must be a string.");
	const owner = collapseLine(value);
	if (!owner) return undefined;
	if (owner.length > OWNER_LIMIT) throw new Error(`owner must be at most ${OWNER_LIMIT} characters.`);
	return owner;
}

function cleanNotes(value: unknown): string | undefined {
	if (typeof value !== "string") throw new Error("notes must be a string.");
	const notes = value
		.split(/\r\n?|\n/)
		.map(line => plainLine(line))
		.join("\n")
		.trim();
	if (!notes) return undefined;
	if (notes.length > NOTES_LIMIT) throw new Error(`notes must be at most ${NOTES_LIMIT} characters.`);
	return notes;
}

function cleanId(value: unknown, field = "id"): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string.`);
	const id = value.trim();
	if (!id) throw new Error(`${field} must not be blank.`);
	if (id.length > 64 || /[\x00-\x1f\x7f-\x9f]/.test(id)) throw new Error(`${field} is not a valid task ID.`);
	return id;
}

function cleanDependencies(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("dependencies must be an array of task IDs.");
	if (value.length > DEPENDENCY_LIMIT) throw new Error(`At most ${DEPENDENCY_LIMIT} dependencies are allowed.`);
	const result: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const id = cleanId(item, "dependencies");
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result;
}

function makeTask(id: string, title: string, status: TaskStatus, owner: string | undefined, dependencies: readonly string[], notes: string | undefined): Task {
	return {
		id,
		title,
		status,
		...(owner ? { owner } : {}),
		dependencies: [...dependencies],
		...(notes ? { notes } : {}),
	};
}

function sameTask(a: Task, b: Task): boolean {
	return a.id === b.id && a.title === b.title && a.status === b.status && a.owner === b.owner
		&& a.notes === b.notes && a.dependencies.length === b.dependencies.length
		&& a.dependencies.every((id, i) => id === b.dependencies[i]);
}

function cloneTask(task: Task): Task {
	return makeTask(task.id, task.title, task.status, task.owner, task.dependencies, task.notes);
}

function numericId(id: string): number | undefined {
	const match = /^t([1-9]\d*)$/.exec(id);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isSafeInteger(value) ? value : undefined;
}

function bumpCounter(state: TaskState, id: string) {
	const value = numericId(id);
	if (value !== undefined) state.nextId = Math.max(state.nextId, value + 1);
}

export function getTask(state: TaskState, rawId: unknown): Task {
	const id = cleanId(rawId);
	const task = state.tasks.find(item => item.id === id);
	if (!task) throw new Error(`Task ${id} was not found.`);
	return task;
}

export function taskMap(tasks: readonly Task[]): Map<string, Task> {
	return new Map(tasks.map(task => [task.id, task]));
}

export function unfinishedDependencies(task: Task, byId: ReadonlyMap<string, Task>): string[] {
	return task.dependencies.filter(id => byId.get(id)?.status !== "completed");
}

export function isBlocked(task: Task, byId: ReadonlyMap<string, Task>): boolean {
	return task.status !== "completed" && unfinishedDependencies(task, byId).length > 0;
}

function blockersText(task: Task, byId: ReadonlyMap<string, Task>): string {
	return task.dependencies
		.filter(id => byId.get(id)?.status !== "completed")
		.map(id => `${id} (${byId.get(id)?.status ?? "missing"})`)
		.join(", ");
}

function pathTo(from: string, target: string, byId: ReadonlyMap<string, Task>, seen: Set<string>): string[] | undefined {
	if (from === target) return [from];
	if (seen.has(from)) return undefined;
	seen.add(from);
	for (const dependency of byId.get(from)?.dependencies ?? []) {
		const rest = pathTo(dependency, target, byId, seen);
		if (rest) return [from, ...rest];
	}
	return undefined;
}

export function findCycle(tasks: readonly Task[], startId: string): string[] | undefined {
	const byId = taskMap(tasks);
	for (const dependency of byId.get(startId)?.dependencies ?? []) {
		if (dependency === startId) return [startId, startId];
		const path = pathTo(dependency, startId, byId, new Set([startId]));
		if (path) return [startId, ...path];
	}
	return undefined;
}

function validateGraph(tasks: readonly Task[], targetId: string) {
	const byId = taskMap(tasks);
	const task = byId.get(targetId);
	if (!task) throw new Error(`Task ${targetId} was not found.`);
	for (const dependency of task.dependencies) {
		if (dependency === targetId) throw new Error(`Task ${targetId} cannot depend on itself.`);
		if (!byId.has(dependency)) throw new Error(`Unknown dependency ${dependency}. Use task_list to see task IDs.`);
	}
	const cycle = findCycle(tasks, targetId);
	if (cycle) {
		const steps = cycle.slice(0, -1).map((id, index) => `${id} depends on ${cycle[index + 1]}`);
		throw new Error(`Dependency cycle: ${steps.join(", ")}.`);
	}

	if (task.status !== "pending") {
		const blocked = task.dependencies.some(id => byId.get(id)!.status !== "completed");
		if (blocked) {
			const verb = task.status === "in_progress" ? "start" : "complete";
			const count = task.dependencies.filter(id => byId.get(id)!.status !== "completed").length;
			throw new Error(`Cannot ${verb} ${task.id}: blocked by ${blockersText(task, byId)}. Complete the blocker${count === 1 ? "" : "s"} first.`);
		}
	}

	if (task.status !== "completed") {
		const active = tasks.filter(other => other.id !== task.id
			&& other.dependencies.includes(task.id)
			&& (other.status === "in_progress" || other.status === "completed"));
		if (active.length) {
			const list = active.map(other => `${other.id} (${other.status})`).join(", ");
			throw new Error(`Cannot move ${task.id} to ${task.status}: ${list} depend${active.length === 1 ? "s" : ""} on it.`);
		}
	}
}

export function createTask(state: TaskState, input: CreateInput): Mutation {
	if (!input || typeof input !== "object") throw new Error("Task input is required.");
	const title = cleanTitle(input.title);
	if (input.status !== undefined && !isStatus(input.status)) {
		throw new Error(`Invalid status "${String(input.status)}". Use pending, in_progress or completed.`);
	}
	const status = input.status ?? "pending";
	const owner = input.owner === undefined ? undefined : cleanOwner(input.owner);
	const notes = input.notes === undefined ? undefined : cleanNotes(input.notes);
	const dependencies = input.dependencies === undefined ? [] : cleanDependencies(input.dependencies);
	const id = `t${state.nextId}`;
	const task = makeTask(id, title, status, owner, dependencies, notes);
	const tasks = [...state.tasks, task];
	validateGraph(tasks, id);
	const next = reconcile({ ...state, tasks, nextId: state.nextId + 1 }, id, status === "completed");
	return {
		state: next,
		task: cloneTask(task),
		entry: { version: 1, action: "create", task: cloneTask(task), ...(state.autoArchive === false && { keepOpen: true }) },
		changed: true,
	};
}

export function updateTask(state: TaskState, rawId: unknown, patch: TaskPatch): Mutation {
	if (!patch || typeof patch !== "object") throw new Error("Task update is required.");
	const id = cleanId(rawId);
	const index = state.tasks.findIndex(task => task.id === id);
	if (index < 0) throw new Error(`Task ${id} was not found.`);
	const existing = state.tasks[index];
	const task = cloneTask(existing);
	let touched = false;

	if (patch.title !== undefined) {
		task.title = cleanTitle(patch.title);
		touched = true;
	}
	if (patch.status !== undefined) {
		if (!isStatus(patch.status)) {
			throw new Error(`Invalid status "${String(patch.status)}". Use pending, in_progress or completed.`);
		}
		task.status = patch.status;
		touched = true;
	}
	if (patch.owner !== undefined) {
		const owner = cleanOwner(patch.owner);
		if (owner === undefined) delete task.owner;
		else task.owner = owner;
		touched = true;
	}
	if (patch.notes !== undefined) {
		const notes = cleanNotes(patch.notes);
		if (notes === undefined) delete task.notes;
		else task.notes = notes;
		touched = true;
	}
	if (patch.dependencies !== undefined) {
		task.dependencies = cleanDependencies(patch.dependencies);
		touched = true;
	}
	if (!touched) throw new Error("Nothing to update. Provide title, status, owner, notes or dependencies.");

	if (sameTask(existing, task)) return { state, task: existing, changed: false };
	const tasks = state.tasks.slice();
	tasks[index] = task;
	validateGraph(tasks, id);
	const next = reconcile({ ...state, tasks }, id, task.status === "completed");
	return {
		state: next,
		task: cloneTask(task),
		entry: { version: 1, action: "update", task: cloneTask(task), ...(state.autoArchive === false && { keepOpen: true }) },
		changed: true,
	};
}

export function readTask(value: unknown): Task | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const item = value as Record<string, unknown>;
	if (typeof item.id !== "string" || typeof item.title !== "string" || !isStatus(item.status)) return undefined;
	const id = item.id.trim();
	const title = collapseLine(item.title);
	if (!id || !title || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return undefined;
	if (!Array.isArray(item.dependencies)) return undefined;
	const dependencies: string[] = [];
	for (const dependency of item.dependencies) {
		if (typeof dependency !== "string") return undefined;
		const dep = dependency.trim();
		if (!dep || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(dep)) return undefined;
		if (!dependencies.includes(dep)) dependencies.push(dep);
	}
	let owner: string | undefined;
	if (item.owner !== undefined) {
		if (typeof item.owner !== "string") return undefined;
		owner = collapseLine(item.owner) || undefined;
	}
	let notes: string | undefined;
	if (item.notes !== undefined) {
		if (typeof item.notes !== "string") return undefined;
		notes = item.notes.split(/\r\n?|\n/).map(line => plainLine(line)).join("\n").trim() || undefined;
	}
	return makeTask(id, title, item.status, owner, dependencies, notes);
}

export function parseEntry(value: unknown): TaskEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const item = value as Record<string, unknown>;
	if (item.version !== 1) return undefined;
	if (item.action === "archive") return { version: 1, action: "archive" };
	if (item.action === "create" || item.action === "update") {
		const task = readTask(item.task);
		return task ? { version: 1, action: item.action, task, ...(item.keepOpen === true && { keepOpen: true }) } : undefined;
	}
	if (item.action === "remove" && typeof item.id === "string") {
		const id = item.id.trim();
		if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return undefined;
		return { version: 1, action: "remove", id };
	}
	return undefined;
}

/** Replay only the entries on one active branch, in root-to-leaf order. */
export function restoreState(branch: readonly SessionEntry[]): TaskState {
	let state = emptyState();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const operation = parseEntry(entry.data);
		if (!operation) continue;
		if (operation.action === "archive") {
			state = fold(state, true);
			continue;
		}
		if (operation.action === "remove") {
			bumpCounter(state, operation.id);
			state.tasks = state.tasks.filter(task => task.id !== operation.id);
			state = fold(reconcile(state, operation.id, false));
			continue;
		}
		bumpCounter(state, operation.task.id);
		if (operation.action === "create") {
			if (state.tasks.some(task => task.id === operation.task.id)) continue;
			state.tasks.push(operation.task);
		} else {
			const index = state.tasks.findIndex(task => task.id === operation.task.id);
			if (index < 0) continue;
			state.tasks[index] = operation.task;
		}
		// Use the original choice on replay, never retroactively hide an earlier batch.
		if (!operation.keepOpen || operation.task.status !== "completed") {
			state = reconcile(state, operation.task.id, operation.task.status === "completed");
		}
	}
	return state;
}

export function filterTasks(tasks: readonly Task[], filter: TaskFilter, graph = tasks): Task[] {
	if (filter === "all") return [...tasks];
	if (filter === "blocked") {
		const byId = taskMap(graph);
		return tasks.filter(task => isBlocked(task, byId));
	}
	return tasks.filter(task => task.status === filter);
}

export function progress(tasks: readonly Task[], graph = tasks): Progress {
	const byId = taskMap(graph);
	const result: Progress = { total: tasks.length, completed: 0, inProgress: 0, pending: 0, blocked: 0 };
	for (const task of tasks) {
		if (task.status === "completed") result.completed++;
		else if (task.status === "in_progress") result.inProgress++;
		else result.pending++;
		if (isBlocked(task, byId)) result.blocked++;
	}
	return result;
}

export function taskDetails(task: Task, tasks: readonly Task[]): TaskDetails {
	const byId = taskMap(tasks);
	return {
		...cloneTask(task),
		blocked: isBlocked(task, byId),
		blockedBy: unfinishedDependencies(task, byId),
		dependents: tasks.filter(other => other.dependencies.includes(task.id)).map(other => other.id),
	};
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
