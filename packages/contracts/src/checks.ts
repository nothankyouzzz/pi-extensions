import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

const channel = "pi.check-runner.v1";
export const JOB_PERMISSION_CHANNEL = "pi.job-permission.v1";
export const SCHEDULED_JOB_TOOL = "job_start";
export interface JobPermissionDecision { decision: "allow" | "ask" | "deny"; reason: string }
export type JobPermission = (ctx: ExtensionContext, tool?: "job_start" | "job_status") => JobPermissionDecision;

export function offerJobPermission(pi: Host, check: JobPermission) {
	return provide(pi, JOB_PERMISSION_CHANNEL, check);
}

export function jobPermission(pi: Host) {
	return discover<JobPermission>(pi, JOB_PERMISSION_CHANNEL);
}

export interface CheckResult {
	status: "done" | "stopped" | "failed" | "timed_out";
	exitCode: number | null;
}

export interface CheckRun {
	id: string;
	finished: Promise<CheckResult | undefined>;
}

// Jobs owns approval and cleanup. The caller captures the workspace only
// after consent. Neither the command nor the resulting evidence is broadcast.
export type CheckRunner = (ctx: ExtensionCommandContext, command: string,
	beforeStart: () => Promise<void>) => Promise<CheckRun | undefined>;

export function offerCheckRunner(pi: Host, run: CheckRunner) {
	return provide(pi, channel, run);
}

export function checkRunner(pi: Host) {
	return discover<CheckRunner>(pi, channel);
}
