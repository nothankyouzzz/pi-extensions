import type { JobPermission } from "./checks.js";

/** Runtime-local callbacks. The event bus only transports a discovery callback.
 * Never put output, snapshots, or a long-lived session context on the bus. */
export type ArtifactSource = "job_status" | "change_summary" | "bash";
export type ArtifactRef = { id: string; bytes: number; truncated: boolean };
export interface ArtifactSink {
	append(chunk: string): void;
	finish(partial?: boolean): ArtifactRef | undefined;
	discard(): void;
}

export type CapturedFile = {
	path: string;
	root: string;
	before: string;
	after: string;
	identity: string;
	previousIdentity: string;
};

export type ChangeRecord = {
	path: string;
	tool: string;
	turn: number;
	request: number;
	created: boolean;
	current: boolean;
	patch?: string;
	truncated?: boolean;
};

/** Only the outcome of an explicit, one-shot /jobs watch. Never the rule,
 * matching line, job id, command or a reference to the running job. */
export type JobWatchEvent = "matched" | "done" | "failed" | "timed_out";

export interface HarnessServices {
	"pi.jobs.watch.v1": (event: JobWatchEvent) => void;
	"pi.job-permission.v1": JobPermission;
	"pi.artifacts.capture.v1": (source: ArtifactSource, job?: string) => ArtifactSink;
	"pi.artifacts.source.v1": (id: string) => ArtifactSource | undefined;
	"pi.changes.record.v1": (files: readonly CapturedFile[]) => void;
	"pi.changes.review.v1": (cwd: string, scope: "request" | "session", path?: string) => Promise<ChangeRecord[]>;
}
