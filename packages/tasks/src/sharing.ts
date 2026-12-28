import type { TaskAccess } from "@nothankyouzzz/pi-contracts/tasks";
import { getTask, isBlocked, taskMap, updateTask, type Mutation, type TaskState } from "./model.ts";

/** List and mutate only IDs explicitly shared by the coordinator. The
 * check and commit run synchronously, so two claimants cannot both win. */
export function taskAccess(read: () => TaskState, commit: (change: Mutation) => void): TaskAccess {
	return (worker, ids, action, id) => {
		const state = read();
		const byId = taskMap(state.tasks);
		if (action === "list") return ids.map(key => {
			const task = getTask(state, key);
			return { id: task.id, title: task.title, status: task.status, owner: task.owner,
				blocked: isBlocked(task, byId) };
		});
		if (!id || !ids.includes(id)) throw new Error("Task not shared with this worker.");
		const task = getTask(state, id);
		const owner = "@" + worker;
		if (task.owner && task.owner !== owner) throw new Error("Task belongs to another owner.");
		if (action === "claim" && task.status === "pending") {
			commit(updateTask(state, id, { owner, status: "in_progress" }));
		} else if (action === "complete" && task.status === "in_progress" && task.owner === owner) {
			commit(updateTask(state, id, { status: "completed" }));
		} else throw new Error("Claim a pending task before completing it.");
		return { id, owner, status: action === "claim" ? "in_progress" : "completed" };
	};
}
