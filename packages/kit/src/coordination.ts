import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { publishActivity, watchActivity, type WorkChannel, type WorkSource, type SnapshotChannel, type ActivitySnapshot } from "@nothankyouzzz/pi-contracts/activity";
import type { JobPermission } from "@nothankyouzzz/pi-contracts/checks";
import { offer, service } from "./services.ts";

type Host = Pick<ExtensionAPI, "events">;
const workChannel = (source: WorkSource): WorkChannel => `pi.activity.v1:busy:${source}`;
const snapshotChannel = (source: string): SnapshotChannel => `pi.activity.v1:snapshot:${source}`;
const compaction = "pi.blockers.v1:compaction";
type Check = () => boolean;

function blocked(check: Check) {
	try { return check() !== false; } catch { return true; }
}

/** A policy query is a fan-in, not a single service. An owner that cannot
 * answer is never taken as permission to interrupt its work. */
export function registerCompactionBlocker(pi: Host, owner: string, check: Check) {
	return pi.events?.on?.(compaction, receive => { if (typeof receive === "function") receive(owner, check); });
}

// Current work owners also answer the old per-source query during mixed upgrades.
export function offerWork(pi: Host, source: WorkSource, busy: Check) {
	const unregister = registerCompactionBlocker(pi, source, busy);
	const legacy = pi.events?.on?.(workChannel(source), receive => { if (typeof receive === "function") receive(busy); });
	return () => { unregister?.(); legacy?.(); };
}

export function queryWork(pi: Host, source: WorkSource): boolean | undefined {
	let result: boolean | undefined;
	pi.events?.emit?.(workChannel(source), (check: Check) => { result = result || blocked(check); });
	return result;
}

// Only the compatibility bridge knows old producer names. Never infer a live
// owner's state from a display event, e.g. a finished Goal needing attention.
const legacySources: WorkSource[] = ["jobs", "loop", "checks", "swarm", "subagents", "goal"];

export function compactionGate(pi: Host) {
	const legacy = new Map<string, Set<string>>();
	const dispose = watchActivity(pi, event => {
		if (!legacySources.some(source => source === event.source)) return;
		if (event.source === "goal" && event.id !== "checks") return;
		const ids = legacy.get(event.source) ?? new Set<string>();
		if (event.state === "running" || event.state === "pending" || (event.state === "waiting" && event.source !== "goal")) ids.add(event.id);
		else ids.delete(event.id);
		legacy.set(event.source, ids);
	});
	function busy() {
		const owners = new Set<string>();
		let pending = false;
		pi.events.emit(compaction, (owner: string, check: Check) => {
			owners.add(owner);
			pending ||= blocked(check);
		});
		return pending || legacySources.some(source => !owners.has(source) &&
			(queryWork(pi, source) ?? !!legacy.get(source)?.size));
	}
	return { busy, dispose };
}

export function offerActivitySnapshot(pi: Host, source: string, snapshot: ActivitySnapshot) {
	return pi.events?.on?.(snapshotChannel(source), leaf => {
		if (leaf !== null && typeof leaf !== "string") return;
		for (const item of snapshot(leaf)) if (item.source === source) publishActivity(pi, item);
	});
}

export function replayActivity(pi: Host, source: string, leaf: string | null) {
	pi.events.emit(snapshotChannel(source), leaf);
}

export const JOB_PERMISSION_CHANNEL = "pi.job-permission.v1";
export const SCHEDULED_JOB_TOOL = "job_start";
export const offerJobPermission = (pi: Host, check: JobPermission) => offer(pi, JOB_PERMISSION_CHANNEL, check);
export const jobPermission = (pi: Host) => service(pi, JOB_PERMISSION_CHANNEL);

/** Never re-use a one-call approval when replaying a cached receipt. */
export function canShowJobOutput(pi: ExtensionAPI, ctx: ExtensionContext) {
	if (!ctx.isProjectTrusted() || !pi.getActiveTools().includes("job_status")) return false;
	const permission = jobPermission(pi)?.(ctx, "job_status");
	return !permission || permission.decision === "allow";
}
