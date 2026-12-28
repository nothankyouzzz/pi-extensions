import { discover, provide, type Host } from "./service.js";

const channel = "pi.shared-tasks.v1";
export type TaskAccess = (worker: string, ids: readonly string[], action: "list" | "claim" | "complete", id?: string) => unknown;

/** The session owner alone validates and commits changes. Workers never
 * get a reference to the session, a task store or an arbitrary patch API. */
export function offerTasks(pi: Host, access: TaskAccess) {
	return provide(pi, channel, access);
}

export function sharedTasks(pi: Host) {
	return discover<TaskAccess>(pi, channel);
}
