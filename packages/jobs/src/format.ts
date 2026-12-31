import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { duration } from "@nothankyouzzz/pi-kit/format";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import type { JobEventKind, JobSummary } from "./manager.ts";
import { sanitizeBlock } from "./output.ts";

export function statusLabel(job: Pick<JobSummary, "status" | "stopping">): string {
	if (job.status === "running") return job.stopping ? "stopping" : "running";
	switch (job.status) {
		case "done": return "done";
		case "failed": return "failed";
		case "stopped": return "stopped";
		case "timed_out": return "timed out";
	}
}

export function statusColor(job: Pick<JobSummary, "status" | "stopping">): ThemeColor {
	if (job.status === "running") return job.stopping ? "warning" : "accent";
	if (job.status === "done") return "success";
	if (job.status === "failed") return "error";
	return "warning";
}

function endedSession(reason?: string): boolean {
	return reason === "session" || reason === "tree" || reason === "shutdown";
}

export function exitDescription(job: Pick<JobSummary, "status" | "exitCode" | "signal" | "stopReason">): string {
	if (job.status === "running") return "";
	if (job.status === "timed_out") return "timed out";
	if (job.status === "stopped") return endedSession(job.stopReason) ? "session ended" : "stopped";
	if (job.exitCode !== null && job.exitCode !== undefined) return `exit ${job.exitCode}`;
	if (job.signal) return `signal ${job.signal}`;
	return "";
}

export function jobLine(job: JobSummary): string {
	const parts = [job.id, statusLabel(job), duration(job.durationMs)];
	if (job.status === "failed" || job.status === "done") {
		const exit = exitDescription(job);
		if (exit) parts.push(exit);
	}
	const command = plainLine(job.command);
	const clipped = command.length > 160 ? command.slice(0, 159) + "…" : command;
	return `${parts.join(" ")} · ${clipped}` + artifactLabel(job);
}

export function jobListText(jobs: readonly JobSummary[]): string {
	if (!jobs.length) return "No background jobs.";
	return jobs.map(jobLine).join("\n");
}

function artifactLabel(job: JobSummary) {
	if (job.artifactState) return " · artifact " + job.artifactState;
	return job.artifact ? " · artifact " + job.artifact.id + (job.artifact.truncated ? " (partial)" : "") : "";
}

export function jobTitle(job: JobSummary): string {
	const exit = job.status === "failed" && job.exitCode !== null && job.exitCode !== undefined ? ` exit ${job.exitCode}` : "";
	return `Job ${job.id} · ${statusLabel(job)}${exit} · ${duration(job.durationMs)}`;
}

export function jobHeader(job: JobSummary): string {
	const parts = [job.id, statusLabel(job), duration(job.durationMs)];
	if (job.status === "failed") {
		const exit = exitDescription(job);
		if (exit) parts.push(exit);
	}
	if (job.status === "stopped" && endedSession(job.stopReason)) parts.push("session ended");
	return parts.join(" · ") + artifactLabel(job);
}

export function activityState(job: JobSummary, kind: JobEventKind): "running" | "done" | "failed" | "removed" {
	if (kind === "removed") return "removed";
	if (job.status === "running") return "running";
	if (job.status === "done") return "done";
	if (job.status === "failed" || job.status === "timed_out") return "failed";
	return "removed";
}

export function activityDetail(job: JobSummary, kind: JobEventKind, reason?: string): string | undefined {
	if (kind === "started") return "started";
	if (kind === "removed") {
		if (reason === "evicted") return "removed from list";
		if (endedSession(reason)) return "session ended";
		return "removed";
	}
	switch (job.status) {
		case "done": return `done · ${duration(job.durationMs)}`;
		case "failed": {
			const exit = exitDescription(job);
			return `${exit || "failed"} · ${duration(job.durationMs)}`;
		}
		case "stopped":
			if (endedSession(job.stopReason)) return "session ended";
			return `stopped · ${duration(job.durationMs)}`;
		case "timed_out": return `timed out · ${duration(job.durationMs)}`;
		default: return undefined;
	}
}

/** Exact command/cwd text for a confirmation dialog, without terminal controls. */
export function jobDialog(job: Pick<JobSummary, "command" | "cwd">): string {
	return `Command:\n${sanitizeBlock(job.command)}\n\nDirectory:\n${sanitizeBlock(job.cwd)}`;
}

export function jobStartMessage(command: string, cwd: string): string {
	return [
		"Pi will run this command in the background:",
		"",
		jobDialog({ command, cwd }),
		"",
		"It keeps running until it finishes, you stop it with /jobs, or the session ends.",
	].join("\n");
}

export function jobStopMessage(job: Pick<JobSummary, "id" | "command" | "cwd">): string {
	return [
		`Stop background job ${job.id}?`,
		"",
		jobDialog(job),
		"",
		"It will receive SIGTERM, then SIGKILL if it does not exit.",
	].join("\n");
}
