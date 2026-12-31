import { discover, provide, type Host } from "./service.js";

const channel = "pi.shared-tasks.v1";
export type TaskAction = "list" | "claim" | "complete";
export type TaskGrant = (worker: string, action: TaskAction, name?: string) => unknown;
export interface TaskAccess {
	(worker: string, ids: readonly string[], action: TaskAction, id?: string): unknown;
	/** Resolve names exactly once at grant time. Older hosts lack this capability. */
	share?: (names: readonly string[]) => TaskGrant;
}

/** The session owner alone validates and commits changes. Workers never
 * get a reference to the session, a task store or an arbitrary patch API. */
export function offerTasks(pi: Host, access: TaskAccess) {
	return provide(pi, channel, access);
}

export function sharedTasks(pi: Host) {
	return discover<TaskAccess>(pi, channel);
}
