import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import {
	FILTER_LABELS, filterTasks, isBlocked, progress, taskDetails, taskMap,
	type Task, type TaskFilter,
} from "./model.ts";

export function progressSummary(tasks: readonly Task[], graph = tasks) {
	const p = progress(tasks, graph);
	return `${p.total} task${p.total === 1 ? "" : "s"} · ${p.completed}/${p.total} completed`
		+ (p.inProgress ? ` · ${p.inProgress} in progress` : "")
		+ (p.blocked ? ` · ${p.blocked} blocked` : "");
}

function taskLines(tasks: readonly Task[], filtered: readonly Task[]): string[] {
	const byId = taskMap(tasks);
	return filtered.map(task => {
		const meta: string[] = [];
		if (task.owner) meta.push(`owner: ${plainLine(task.owner)}`);
		if (isBlocked(task, byId)) {
			const blockers = task.dependencies.filter(id => byId.get(id)?.status !== "completed");
			const shown = blockers.slice(0, 5);
			meta.push(`blocked by ${shown.join(", ")}${blockers.length > shown.length ? ` +${blockers.length - shown.length} more` : ""}`);
		}
		return `${task.id} [${task.status}] ${plainLine(task.title)}${meta.length ? ` — ${meta.join(" · ")}` : ""}`;
	});
}

function progressCounts(p: ReturnType<typeof progress>): string {
	return `${p.completed}/${p.total} completed`
		+ (p.inProgress ? ` · ${p.inProgress} in progress` : "")
		+ (p.blocked ? ` · ${p.blocked} blocked` : "");
}

/** One bounded page of matching tasks, with a clear range and next offset. */
export function taskPageText(
	tasks: readonly Task[], matched: readonly Task[], scope: string, offset = 0, limit = matched.length, graph = tasks,
): string {
	const p = progress(tasks, graph);
	if (!p.total) return "No tasks yet. Use task_create to add one.";
	if (!matched.length) {
		return `${progressSummary(tasks, graph)}\nNo tasks match ${scope || "the filters"}. Use task_list without filters to see all tasks.`;
	}
	if (offset >= matched.length) {
		return `${progressSummary(tasks, graph)}\nNo tasks at offset ${offset}: ${matched.length} matching task${matched.length === 1 ? "" : "s"}${scope ? ` (${scope})` : ""}. Use offset=0 for the first page; task_get <id> still reads any task.`;
	}
	const page = matched.slice(offset, offset + Math.max(0, limit));
	const start = offset + 1;
	const end = offset + page.length;
	const hasMore = end < matched.length;
	const truncated = offset > 0 || hasMore;
	const allShown = offset === 0 && end === matched.length;
	const header = !scope && allShown
		? progressSummary(tasks, graph)
		: allShown
			? `Showing ${matched.length} of ${p.total} tasks (${scope}) · ${progressCounts(p)}`
			: `Showing ${start}–${end} of ${matched.length} matching task${matched.length === 1 ? "" : "s"}${scope ? ` (${scope})` : ""} · ${progressCounts(p)}`;
	const lines = [header, ...taskLines(graph, page)];
	if (truncated) {
		const hints: string[] = [];
		if (hasMore) hints.push(`More tasks available: call task_list with offset=${end}${scope ? " and the same filters" : ""}.`);
		if (offset > 0) hints.push("Use offset=0 for the first page.");
		hints.push("Use task_get <id> for one task's full details.");
		lines.push(hints.join(" "));
	}
	return lines.join("\n");
}

export function taskSubsetText(tasks: readonly Task[], filtered: readonly Task[], scope: string): string {
	return taskPageText(tasks, filtered, scope, 0, filtered.length);
}

export function taskListText(tasks: readonly Task[], filter: TaskFilter = "all", graph = tasks): string {
	const filtered = filterTasks(tasks, filter, graph);
	return taskPageText(tasks, filtered, filter === "all" ? "" : FILTER_LABELS[filter] + " filter", 0, filtered.length, graph);
}

export function taskGetText(task: Task, tasks: readonly Task[]): string {
	const byId = taskMap(tasks);
	const details = taskDetails(task, tasks);
	const lines = [
		`${task.id} [${task.status}] ${plainLine(task.title)}`,
		`Owner: ${task.owner ? plainLine(task.owner) : "none"}`,
	];
	if (task.dependencies.length) {
		lines.push("Blocked by:");
		for (const id of task.dependencies) {
			const dependency = byId.get(id);
			lines.push(dependency
				? `  ${dependency.id} [${dependency.status}] ${plainLine(dependency.title)}`
				: `  ${id} (missing)`);
		}
	} else {
		lines.push("Blocked by: none");
	}
	if (details.dependents.length) {
		lines.push("Blocks:");
		for (const id of details.dependents) {
			const dependent = byId.get(id);
			if (dependent) lines.push(`  ${dependent.id} [${dependent.status}] ${plainLine(dependent.title)}`);
		}
	} else {
		lines.push("Blocks: none");
	}
	if (task.notes) {
		lines.push("Notes:");
		for (const line of task.notes.split("\n")) lines.push(`  ${plainLine(line)}`);
	} else {
		lines.push("Notes: none");
	}
	return lines.join("\n");
}
