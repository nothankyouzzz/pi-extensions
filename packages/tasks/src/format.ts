import { filterTasks, isBlocked, named, progress, taskMap, taskView, type Task, type TaskFilter, type TaskState } from "./model.ts";

function rows(items: readonly Task[], graph: readonly Task[]) {
	const byId = taskMap(graph);
	return items.map(task => {
		const mark = task.status === "completed" ? "✓" : task.status === "in_progress" ? "→" : "○";
		const owner = task.owner ? ` · ${task.owner}` : "";
		const blocked = isBlocked(task, byId) ? " · blocked" : "";
		return `${mark} ${task.title}${owner}${blocked}`;
	});
}

export function taskListText(tasks: readonly Task[], filter: TaskFilter = "all", graph = tasks): string {
	const list = filterTasks(tasks, filter, graph);
	if (!list.length) return tasks.length ? "No matching tasks." : "No current tasks.";
	const p = progress(tasks, graph);
	return [`Tasks · ${p.completed}/${p.total} completed`, ...rows(list, graph)].join("\n");
}

/** The tool projection never exposes graph keys, prior batches or bulk notes. */
export function report(state: TaskState, name?: string, offset = 0, closed?: number) {
	const live = taskView(state);
	const counts = progress(live);
	const graph = taskMap(live);
	const page = name === undefined ? live.slice(offset, offset + 50) : [named(live, name)];
	const names = (ids: string[]) => ids.map(id => graph.get(id)?.title ?? "(missing)");
	const tasks = page.map(t => ({ name: t.title, status: t.status, ...(t.owner && { owner: t.owner }), blocked: isBlocked(t, graph),
		...(name !== undefined && { ...(t.notes && { notes: t.notes }), dependencies: names(t.dependencies),
			dependents: live.filter(item => item.dependencies.includes(t.id)).map(item => item.title) }) }));
	const end = offset + page.length;
	const nextOffset = name === undefined && end < live.length ? end : undefined;
	let text: string;
	if (closed !== undefined) text = !closed ? "Batch cleared." : closed === 1 ? "Task completed." : `All ${closed} tasks completed.`;
	else if (!live.length) text = "No current tasks.";
	else if (name !== undefined) text = JSON.stringify(tasks[0]);
	else {
		const lines = [`Tasks · ${counts.completed}/${counts.total} completed`, ...rows(page, live)];
		if (nextOffset !== undefined) lines.push(`More: task_list with offset=${nextOffset}.`);
		if (!page.length) lines.push("No tasks at this offset.");
		text = lines.join("\n");
	}
	const data = { tasks, progress: { ...counts }, ...(nextOffset !== undefined && { nextOffset }) };
	return { content: [{ type: "text" as const, text }], details: data, structuredContent: data };
}
