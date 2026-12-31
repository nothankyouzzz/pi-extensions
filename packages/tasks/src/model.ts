import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { legacyReader } from "./legacy.ts";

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
}

export interface TaskIndex {
	all: Map<string, Task>;
	live: Map<string, Task>;
	archived: Map<string, number>;
	nextId: number;
	batch: number;
}

export interface TaskInput {
	name: string;
	status?: TaskStatus;
	owner?: string;
	notes?: string;
	dependencies?: string[];
}
export interface Patch {
	add?: TaskInput[];
	update?: (TaskInput & { rename?: string })[];
	remove?: string[];
}

export interface PatchEntry {
	version: 2;
	action: "patch";
	add: Task[];
	update: Task[];
	remove: string[];
}

export type TaskEntry = PatchEntry
	| { version: 1; action: "create" | "update"; task: Task; keepOpen?: true }
	| { version: 1; action: "remove"; id: string }
	| { version: 1; action: "archive" };

export interface Mutation {
	state: TaskState;
	entry?: PatchEntry;
	closed?: number;
}

export interface Progress {
	total: number;
	completed: number;
	inProgress: number;
	pending: number;
	blocked: number;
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

export function cleanName(value: unknown): string {
	if (typeof value !== "string") throw new Error("name must be a string.");
	const title = value.trim();
	if (plainLine(title) !== title) throw new Error("Task names must be plain, single-line text.");
	if (!title) throw new Error("name must not be blank.");
	if (title.length > TITLE_LIMIT) throw new Error(`name must be at most ${TITLE_LIMIT} characters.`);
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

function sameTask(a: Task, b: Task): boolean {
	return a.id === b.id && a.title === b.title && a.status === b.status && a.owner === b.owner
		&& a.notes === b.notes && a.dependencies.length === b.dependencies.length
		&& a.dependencies.every((id, i) => id === b.dependencies[i]);
}

export function taskMap(tasks: readonly Task[]): Map<string, Task> {
	return new Map(tasks.map(task => [task.id, task]));
}

export function isBlocked(task: Task, byId: ReadonlyMap<string, Task>): boolean {
	return task.status !== "completed" && task.dependencies.some(id => byId.get(id)?.status !== "completed");
}

export function named(tasks: readonly Task[], name: string) {
	const title = cleanName(name);
	const found = tasks.find(t => t.title === title);
	if (!found) throw new Error(`Unknown current task: ${title}.`);
	return found;
}

function indexNames(tasks: Iterable<Task>) {
	const names = new Map<string, Task>();
	for (const task of tasks) {
		if (names.has(task.title)) throw new Error(`Duplicate task name: ${task.title}.`);
		names.set(task.title, task);
	}
	return names;
}

// Validate the final graph, never intermediate states of a single write.
function validate(tasks: Map<string, Task>) {
	const checked = new Set<string>(), path = new Set<string>();
	function visit(task: Task) {
		if (checked.has(task.id)) return;
		if (path.has(task.id)) {
			const cycle = [...path, task.id].map(id => tasks.get(id)!.title);
			throw new Error("Dependency cycle: " + cycle.join(" → "));
		}
		path.add(task.id);
		for (const id of task.dependencies) {
			const dep = tasks.get(id);
			if (!dep) throw new Error(`Cannot remove a dependency of ${task.title}. Update its dependencies in the same write.`);
			if (dep === task) throw new Error(`${task.title} cannot depend on itself.`);
			visit(dep);
			if (task.status !== "pending" && dep.status !== "completed") {
				throw new Error(`Cannot ${task.status === "in_progress" ? "start" : "complete"} ${task.title}: blocked by ${dep.title} (${dep.status}).`);
			}
		}
		path.delete(task.id);
		checked.add(task.id);
	}
	for (const task of tasks.values()) visit(task);
}

function edit(input: TaskInput & { rename?: string }, id: string, previous?: Task): Task {
	const title = cleanName(input.rename ?? input.name);
	const status = input.status ?? previous?.status ?? "pending";
	if (!isStatus(status)) throw new Error("Invalid status.");
	const owner = input.owner === undefined ? previous?.owner : cleanOwner(input.owner);
	const notes = input.notes === undefined ? previous?.notes : cleanNotes(input.notes);
	return { id, title, status, ...(owner && { owner }), ...(notes && { notes }), dependencies: previous?.dependencies ?? [] };
}

/** The durable format is keyed by stable identities. Resolve the names only
 * once, against the original targets and the final namespace respectively. */
function compilePatch(index: TaskIndex, { add = [], update = [], remove = [] }: Patch): PatchEntry | undefined {
	if (!add.length && !update.length && !remove.length) throw new Error("Provide tasks to add, update or remove.");
	const names = indexNames(index.live.values());
	const touched = new Set<string>();
	function target(name: string) {
		const title = cleanName(name);
		const task = names.get(title);
		if (!task) throw new Error(`Unknown current task: ${title}.`);
		if (touched.has(task.id)) throw new Error(`Conflicting changes for ${title}.`);
		touched.add(task.id);
		return task;
	}
	const removed = remove.map(name => target(name).id);
	const changes = update.map(input => {
		const task = target(input.name);
		if (Object.keys(input).length === 1) throw new Error(`No changes specified for ${task.title}.`);
		return edit(input, task.id, task);
	});
	const additions = add.map((input, i) => edit(input, `t${index.nextId + i}`));
	// The original names have served their purpose. Reuse that index for
	// resolving forward references; applyPatch validates final uniqueness.
	for (const id of touched) names.delete(index.live.get(id)!.title);
	for (const task of [...changes, ...additions]) names.set(task.title, task);
	function resolve(task: Task, input: TaskInput) {
		if (input.dependencies === undefined) return;
		if (input.dependencies.length > DEPENDENCY_LIMIT) throw new Error("Too many dependencies.");
		task.dependencies = [...new Set(input.dependencies.map(name => {
			const dep = names.get(cleanName(name));
			if (!dep) throw new Error(`Unknown dependency: ${name}.`);
			return dep.id;
		}))];
	}
	additions.forEach((task, i) => resolve(task, add[i]));
	changes.forEach((task, i) => resolve(task, update[i]));
	const changed = changes.filter(t => !sameTask(t, index.live.get(t.id)!));
	if (!changed.length && !removed.length && !additions.length) return;
	return { version: 2, action: "patch", add: additions, update: changed, remove: removed };
}

function buildIndex(state: TaskState): TaskIndex {
	return {
		all: taskMap(state.tasks), live: taskMap(taskView(state)), archived: new Map(state.archived),
		batch: state.batch, nextId: state.nextId,
	};
}

function snapshot(index: TaskIndex): TaskState {
	return { tasks: [...index.all.values()], archived: index.archived, batch: index.batch, nextId: index.nextId };
}

/** The one v2 transition, for live edits and replay alike. The caller owns
 * the indexes; validation only copies the active batch, never the archive. */
function applyPatch(index: TaskIndex, patch: PatchEntry): number | undefined {
	const next = new Map(index.live);
	let nextId = index.nextId;
	if (!patch.add.length && !patch.remove.length && !patch.update.length) throw new Error("Empty patch.");
	for (const id of patch.remove) if (!next.delete(id)) throw new Error("Unknown removal.");
	const updated = new Set<string>();
	for (const task of patch.update) {
		if (!next.has(task.id) || updated.has(task.id)) throw new Error("Invalid update target.");
		updated.add(task.id);
		next.set(task.id, task);
	}
	for (const task of patch.add) {
		if (task.id !== `t${nextId++}` || index.all.has(task.id)) throw new Error("Invalid new task identity.");
		next.set(task.id, task);
	}
	indexNames(next.values());
	validate(next);

	for (const id of patch.remove) index.all.delete(id);
	for (const task of [...patch.update, ...patch.add]) index.all.set(task.id, task);
	index.nextId = nextId;
	index.live = next;
	for (const task of next.values()) if (task.status !== "completed") return;
	const closed = next.size;
	for (const id of next.keys()) index.archived.set(id, index.batch);
	index.batch++;
	index.live.clear();
	return closed;
}

export function writeTasks(state: TaskState, input: Patch): Mutation {
	const index = buildIndex(state);
	const entry = compilePatch(index, input);
	if (!entry) return { state };
	const closed = applyPatch(index, entry);
	return { state: snapshot(index), entry, ...(closed !== undefined && { closed }) };
}

export function readTask(value: unknown): Task | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const item = value as Record<string, unknown>;
	if (typeof item.id !== "string" || typeof item.title !== "string" || !isStatus(item.status)) return undefined;
	const id = item.id.trim();
	const title = plainLine(item.title);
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
	return { id, title, status: item.status, ...(owner && { owner }), dependencies, ...(notes && { notes }) };
}

export function parseEntry(value: unknown): TaskEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const item = value as Record<string, unknown>;
	if (item.version === 2 && item.action === "patch") {
		if (!Array.isArray(item.add) || !Array.isArray(item.update) || !Array.isArray(item.remove)) return;
		const add = item.add.map(readTask), update = item.update.map(readTask);
		if (add.some(t => !t) || update.some(t => !t) || item.remove.some(id => typeof id !== "string")) return;
		return { version: 2, action: "patch", add: add as Task[], update: update as Task[], remove: item.remove };
	}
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
	const index = buildIndex(emptyState());
	let legacy: ReturnType<typeof legacyReader> | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const operation = parseEntry(entry.data);
		if (!operation) continue;
		if (operation.version === 1) {
			legacy ??= legacyReader(index, TITLE_LIMIT);
			legacy.apply(operation);
			continue;
		}
		legacy?.finish();
		legacy = undefined;
		try { applyPatch(index, operation); }
		catch { /* Skip the entire invalid entry, never a partial mutation. */ }
	}
	legacy?.finish();
	return snapshot(index);
}

export function filterTasks(tasks: readonly Task[], filter: TaskFilter, graph = tasks): Task[] {
	if (filter === "all") return [...tasks];
	if (filter === "blocked") {
		const byId = taskMap(graph);
		return tasks.filter(task => isBlocked(task, byId));
	}
	return tasks.filter(task => task.status === filter);
}

export function progress(tasks: readonly Task[], graph: readonly Task[] | ReadonlyMap<string, Task> = tasks): Progress {
	const byId = "get" in graph ? graph : taskMap(graph);
	const result: Progress = { total: tasks.length, completed: 0, inProgress: 0, pending: 0, blocked: 0 };
	for (const task of tasks) {
		if (task.status === "completed") result.completed++;
		else if (task.status === "in_progress") result.inProgress++;
		else result.pending++;
		if (isBlocked(task, byId)) result.blocked++;
	}
	return result;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
