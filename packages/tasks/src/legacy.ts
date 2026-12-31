import type { TaskEntry, TaskIndex } from "./model.ts";

type LegacyEntry = Extract<TaskEntry, { version: 1 }>;

/** A contiguous run of v1 entries had its own archive/reopen rules. Preserve
 * that history and convert the surviving live items once at the v2 boundary. */
export function legacyReader(index: TaskIndex, titleLimit: number) {
	const { all, archived } = index;
	const unfinished = new Set<string>(), ready = new Set<string>();
	for (const task of index.live.values()) (task.status === "completed" ? ready : unfinished).add(task.id);

	function archive() {
		if (!ready.size) return;
		for (const id of ready) archived.set(id, index.batch);
		index.batch++;
		ready.clear();
	}

	function apply(entry: LegacyEntry) {
		if (entry.action === "archive") return archive();
		const id = entry.action === "remove" ? entry.id : entry.task.id;
		const serial = /^t([1-9]\d*)$/.exec(id);
		if (serial && Number.isSafeInteger(Number(serial[1]))) index.nextId = Math.max(index.nextId, Number(serial[1]) + 1);
		if (entry.action === "remove") {
			all.delete(id);
			unfinished.delete(id);
			ready.delete(id);
			archived.delete(id);
			if (!unfinished.size) archive();
			return;
		}
		if (entry.action === "create" ? all.has(id) : !all.has(id)) return;
		all.set(id, entry.task);
		if (entry.task.status === "completed") {
			unfinished.delete(id);
			if (!archived.has(id)) ready.add(id);
			if (!entry.keepOpen && !unfinished.size) archive();
		} else {
			unfinished.add(id);
			ready.delete(id);
			archived.delete(id);
		}
	}

	function finish() {
		if (!unfinished.size) archive();
		index.live.clear();
		const names = new Set<string>(), counts = new Map<string, number>();
		for (const [id, task] of all) {
			if (archived.has(id)) continue;
			const base = task.title.slice(0, titleLimit);
			let name = base, n = counts.get(base) ?? 1;
			while (names.has(name)) {
				const suffix = ` (${++n})`;
				name = base.slice(0, titleLimit - suffix.length) + suffix;
			}
			counts.set(base, n);
			names.add(name);
			const migrated = { ...task, title: name, dependencies: task.dependencies.filter(key => !archived.has(key)) };
			all.set(id, migrated);
			index.live.set(id, migrated);
		}
	}
	return { apply, finish };
}
