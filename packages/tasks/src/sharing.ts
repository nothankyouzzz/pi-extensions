import type { TaskAccess } from "@nothankyouzzz/pi-contracts/tasks";
import { cleanName, isBlocked, named, taskMap, taskView, writeTasks, type Mutation, type TaskState } from "./model.ts";

/** IDs stay on the host. A grant follows a rename, never a replacement with the same name. */
export function taskAccess(read: () => TaskState, commit: (change: Mutation) => void): TaskAccess {
	const access: TaskAccess = (worker, ids, action, id) => {
		const state = read();
		const byId = taskMap(taskView(state));
		if (action === "list") return ids.flatMap(key => {
			const task = byId.get(key);
			return task ? [{ id: key, title: task.title, status: task.status, owner: task.owner, blocked: isBlocked(task, byId) }] : [];
		});
		const task = id && ids.includes(id) && byId.get(id);
		if (!task) throw new Error("Task not shared with this worker.");
		const owner = "@" + worker;
		if (task.owner && task.owner !== owner) throw new Error("Task belongs to another owner.");
		if (isBlocked(task, byId)) throw new Error("Task is blocked.");
		const claim = action === "claim" && task.status === "pending";
		if (!claim && !(action === "complete" && task.status === "in_progress" && task.owner === owner)) {
			throw new Error("Claim a pending task before completing it.");
		}
		const status = claim ? "in_progress" : "completed";
		commit(writeTasks(state, { update: [{ name: task.title, status, owner }] }));
		return { id, owner, status };
	};
	access.share = names => {
		const live = taskView(read());
		const ids = names.map(name => named(live, name).id);
		return (worker, action, name) => {
			const shared = taskView(read()).filter(t => ids.includes(t.id));
			if (action === "list") {
				const graph = taskMap(read().tasks);
				return shared.map(t => ({ name: t.title, status: t.status, owner: t.owner, blocked: isBlocked(t, graph) }));
			}
			const task = name && shared.find(t => t.title === cleanName(name));
			if (!task) throw new Error("Task not shared with this worker.");
			access(worker, ids, action, task.id);
			return { name: task.title, owner: "@" + worker, status: action === "claim" ? "in_progress" : "completed" };
		};
	};
	return access;
}
