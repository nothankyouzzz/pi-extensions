import type { ArtifactRef, ArtifactSink, JobWatchEvent } from "@nothankyouzzz/pi-contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { OutputBuffer, type OutputLimits } from "./output.ts";

export type JobStatus = "running" | "done" | "failed" | "stopped" | "timed_out";
export type StopReason = "user" | "tool" | "timeout" | "session" | "tree" | "shutdown";
export type JobEventKind = "started" | "settled" | "removed";

export interface JobSummary {
	id: string;
	command: string;
	cwd: string;
	status: JobStatus;
	stopping: boolean;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	durationMs: number;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stopReason?: StopReason;
	outputLines: number;
	outputTruncated: boolean;
	artifact?: ArtifactRef;
	artifactState?: "expired" | "unavailable";
}

export type Trigger = "exit" | "failure" | { match: string };
export type WatchEvent = JobWatchEvent;
interface Watch {
	trigger: Trigger;
	deliver(event: WatchEvent): unknown;
}

export interface JobEvent {
	notified?: boolean;
	id: string;
	kind: JobEventKind;
	job: JobSummary;
	/** Set for "removed": why a finished job left the tracked list. */
	reason?: "evicted" | StopReason;
}

export interface JobRead {
	job: JobSummary;
	lines: string[];
	omittedLines: number;
	truncated: boolean;
}

export type JobCompletion = Readonly<Omit<JobRead, "job" | "lines">> & {
	readonly job: Readonly<JobSummary>;
	readonly lines: readonly string[];
};

type TailLimits = { maxLines?: number; maxBytes?: number };

/** Applies equally to a live log or the detached tail of a completed call. */
export function tail(read: JobCompletion, { maxLines, maxBytes }: TailLimits): JobRead {
	let start = Math.max(0, read.lines.length - (maxLines ?? read.lines.length));
	const lines = read.lines;
	let bytes = 0;
	if (maxBytes !== undefined) {
		for (let i = lines.length - 1; i >= start; i--) {
			bytes += Buffer.byteLength(lines[i]) + (i < lines.length - 1 ? 1 : 0);
			if (bytes > maxBytes) { start = i + 1; break; }
		}
	}
	const kept = lines.slice(start);
	// A single long line can itself exceed a share of the wait-all budget.
	if (start === lines.length && lines.length && maxLines !== 0 && maxBytes !== undefined && maxBytes > 0) {
		const last = Buffer.from(lines.at(-1)!);
		let from = Math.max(0, last.length - maxBytes);
		while ((last[from] & 0xc0) === 0x80) from++;
		kept.push(last.toString("utf8", from));
		start--;
	}
	return { job: read.job, lines: kept, omittedLines: read.omittedLines + start,
		truncated: read.truncated || start > 0 || (maxBytes !== undefined && bytes > maxBytes) };
}

interface LaunchOptions {
	expectedGeneration?: number;
	timeoutMs?: number;
	capture?: (id: string) => ArtifactSink | undefined;
	onComplete?: (result: JobCompletion) => void;
}

export interface ManagerOptions {
	maxRunning?: number;
	maxJobs?: number;
	maxRuntimeMs?: number;
	killGraceMs?: number;
	output?: Partial<OutputLimits>;
	onEvent?: (event: JobEvent) => void;
	now?: () => number;
}

export const managerDefaults = {
	maxRunning: 8,
	maxJobs: 20,
	maxRuntimeMs: 30 * 60 * 1000,
	killGraceMs: 1_500,
};

// Everything except newline: CR, ANSI/OSC, tabs, C1 controls, bidi overrides and
// Unicode line separators could make a confirmed command look different from what runs.
const unsafeText = /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/u;
const unsafePath = /[\x00-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/u;

export function hasUnsafeCharacters(text: string): boolean {
	return unsafeText.test(text);
}

export function commandProblem(command: unknown): string | undefined {
	if (typeof command !== "string" || !command.trim()) return "Enter a command to run.";
	if (command.length > 4_096) return "Command is too long (4096 characters max).";
	if (hasUnsafeCharacters(command)) return "Command contains control or bidirectional characters that could hide it. Rewrite it with ordinary text and newlines only.";
	return undefined;
}

export function cwdProblem(cwd: unknown): string | undefined {
	if (typeof cwd !== "string" || !cwd) return "The session has no working directory.";
	if (unsafePath.test(cwd)) return "Working directory contains control or bidirectional characters.";
	if (!isDirectory(cwd)) return `Working directory does not exist: ${cwd}`;
	return undefined;
}

let nextId = 1;

interface Job {
	summary: Omit<JobSummary, "durationMs" | "outputLines" | "outputTruncated">;
	child?: ChildProcess;
	buffer: OutputBuffer;
	done: Promise<void>;
	resolveDone: () => void;
	runtimeTimer?: ReturnType<typeof setTimeout>;
	killTimer?: ReturnType<typeof setTimeout>;
	forceTimer?: ReturnType<typeof setTimeout>;
	exitTimer?: ReturnType<typeof setTimeout>;
	settled: boolean;
	exited: boolean;
	detached?: boolean;
	watch?: Watch;
	capture?: ArtifactSink;
	onComplete?: LaunchOptions["onComplete"];
}

function signalGroup(pid: number | undefined, child: ChildProcess | undefined, signal: NodeJS.Signals): void {
	if (process.platform !== "win32" && pid && pid > 0 && pid !== process.pid) {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// The group may already be gone; try the direct child handle.
		}
	}
	try {
		child?.kill(signal);
	} catch {
		// The process may already be gone.
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export class JobManager {
	private readonly options: Required<Omit<ManagerOptions, "onEvent" | "output">> & { output: OutputLimits; onEvent?: (event: JobEvent) => void };
	private readonly jobs = new Map<string, Job>();
	private _revision = 0;
	private _generation = 0;

	/** Bumps on reset; pending confirmations compare it before spawning. */
	get generation(): number {
		return this._generation;
	}

	/** Bumps on output, status and list changes so live views know when to redraw. */
	get revision(): number {
		return this._revision;
	}

	private touch(): void {
		this._revision++;
	}

	constructor(options: ManagerOptions = {}) {
		const limits: OutputLimits = {
			maxBytes: options.output?.maxBytes ?? 48 * 1024,
			maxLines: options.output?.maxLines ?? 800,
			maxLineLength: options.output?.maxLineLength ?? 2_000,
		};
		this.options = {
			maxRunning: options.maxRunning ?? managerDefaults.maxRunning,
			maxJobs: options.maxJobs ?? managerDefaults.maxJobs,
			maxRuntimeMs: options.maxRuntimeMs ?? managerDefaults.maxRuntimeMs,
			killGraceMs: options.killGraceMs ?? managerDefaults.killGraceMs,
			output: limits,
			onEvent: options.onEvent,
			now: options.now ?? Date.now,
		};
		if (this.options.maxRunning < 1 || this.options.maxJobs < this.options.maxRunning || this.options.maxRuntimeMs < 1 || this.options.killGraceMs < 0) {
			throw new RangeError("Invalid job manager limits.");
		}
	}

	start(command: string, cwd: string, expectedGeneration?: number, timeoutMs = this.options.maxRuntimeMs,
		capture?: (id: string) => ArtifactSink | undefined): JobSummary {
		return this.launch(command, cwd, { expectedGeneration, timeoutMs, capture });
	}

	launch(command: string, cwd: string, options: LaunchOptions): JobSummary {
		const { expectedGeneration, capture, timeoutMs = this.options.maxRuntimeMs, onComplete } = options;
		const commandIssue = commandProblem(command);
		if (commandIssue) throw new Error(commandIssue);
		const cwdIssue = cwdProblem(cwd);
		if (cwdIssue) throw new Error(cwdIssue);
		if (expectedGeneration !== undefined && expectedGeneration !== this._generation) {
			throw new Error("The session changed before the job could start.");
		}
		if (this.runningCount() >= this.options.maxRunning) {
			throw new Error(`Too many running jobs (maximum ${this.options.maxRunning}). Stop one first.`);
		}
		this.makeRoom();

		const id = `j${nextId++}`;
		let child: ChildProcess;
		try {
			child = spawn(command, {
				cwd,
				shell: true,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			throw new Error(`Could not start job: ${error instanceof Error ? error.message : "spawn failed"}`);
		}

		let resolveDone!: () => void;
		const done = new Promise<void>(resolve => { resolveDone = resolve; });
		const job: Job = {
			summary: {
				id, command, cwd, status: "running", stopping: false,
				pid: child.pid,
				startedAt: this.options.now(),
				exitCode: null, signal: null,
			},
			child, buffer: new OutputBuffer(this.options.output),
			done, resolveDone, onComplete, settled: false, exited: false,
		};
		// Retention is optional. A failed sink never stops the child or pipe draining.
		try { job.capture = capture?.(id); } catch { /* use the tail only */ }
		this.jobs.set(id, job);
		this.touch();

		const stream = (chunk: string) => {
			if (job.detached || job.settled) return;
			try { job.capture?.append(chunk); } catch { job.capture = undefined; }
			const watch = job.watch;
			const match = watch?.trigger;
			// Observe sanitized output before the bounded log can evict a line.
			job.buffer.append(chunk, typeof match === "object" ? line => {
				if (job.watch === watch && line.includes(match.match)) {
					job.watch = undefined;
					if (watch) this.deliver(watch, "matched");
				}
			} : undefined);
			this.touch();
		};
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", stream);
		child.stderr?.on("data", stream);

		child.on("error", error => {
			job.buffer.append(`\n[Could not run command: ${error.message}]\n`);
			job.buffer.end();
			this.finalize(job, true);
		});
		child.on("exit", (code, signal) => {
			job.exited = true;
			job.summary.exitCode = code;
			job.summary.signal = signal;
			// A shell can exit while a background child still holds the pipe or group.
			signalGroup(job.summary.pid, job.child, "SIGKILL");
			if (job.settled) return;
			// Normal order is exit then close. Guard against a grandchild keeping stdio open.
			job.exitTimer = setTimeout(() => this.finalize(job), 100);
			job.exitTimer.unref?.();
		});
		child.on("close", (code, signal) => {
			job.exited = true;
			if (job.summary.exitCode === null) job.summary.exitCode = code;
			if (job.summary.signal === null) job.summary.signal = signal;
			job.buffer.end();
			this.finalize(job);
		});

		job.runtimeTimer = setTimeout(() => this.requestStop(job, "timeout"), Math.min(timeoutMs, this.options.maxRuntimeMs));
		job.runtimeTimer.unref?.();

		const summary = this.summary(job);
		this.options.onEvent?.({ id, kind: "started", job: summary });
		return summary;
	}

	list(): JobSummary[] {
		return [...this.jobs.values()].map(job => this.summary(job));
	}

	get(id: string): JobSummary | undefined {
		const job = this.jobs.get(id);
		return job ? this.summary(job) : undefined;
	}

	hasRunning(): boolean {
		return this.runningCount() > 0;
	}

	runningCount(): number {
		let count = 0;
		for (const job of this.jobs.values()) if (!job.settled) count++;
		return count;
	}

	read(id: string, options: TailLimits = {}): JobRead | undefined {
		const job = this.jobs.get(id);
		return job && tail({ job: this.summary(job), ...job.buffer.snapshot() }, options);
	}

	/** A detached UI or failing listener must not interrupt pipe draining or cleanup. */
	private deliver(watch: Watch, event: WatchEvent) {
		try { return watch.deliver(event) !== false; }
		catch { return false; }
	}

	/** One watch per running job. No polling and no raw text in delivery. */
	watch(id: string, trigger: Trigger, deliver: Watch["deliver"]) {
		const job = this.jobs.get(id);
		if (!job || job.settled || job.summary.stopping) throw new Error("Choose a running job.");
		if (job.watch) throw new Error(`Already watching ${id}. Use /jobs unwatch ${id} first.`);
		if (typeof trigger === "object" && job.buffer.snapshot().lines.some(line => line.includes(trigger.match))) {
			deliver("matched");
			return;
		}
		job.watch = { trigger, deliver };
	}

	unwatch(id: string): boolean {
		const job = this.jobs.get(id);
		if (!job?.watch) return false;
		job.watch = undefined;
		return true;
	}

	watches() {
		return [...this.jobs].flatMap(([id, job]) => job.watch
			? [{ id, on: typeof job.watch.trigger === "string" ? job.watch.trigger : "match" }] : []);
	}

	/** Ask a job to stop. The returned promise settles after the process is reaped or force-finalized. */
	stop(id: string, reason: StopReason = "user"): Promise<void> {
		const job = this.jobs.get(id);
		if (!job) return Promise.resolve();
		if (!job.settled) this.requestStop(job, reason, reason === "session" || reason === "tree" || reason === "shutdown");
		return job.done;
	}

	/** A check follows this job object, never a later job with the same label. */
	async completion(id: string) {
		const job = this.jobs.get(id);
		if (!job) return;
		await job.done;
		const { status, exitCode } = job.summary;
		if (job.detached || status === "running") return;
		return { status, exitCode };
	}

	/** Without a deadline, wait on process completion or cancellation only. */
	async waitForSettle(id: string, waitMs?: number, signal?: AbortSignal): Promise<boolean> {
		const job = this.jobs.get(id);
		if (!job) return false;
		if (job.settled) return true;
		if (signal?.aborted) return false;
		return new Promise<boolean>(resolve => {
			let finished = false;
			const finish = (value: boolean) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const onAbort = () => finish(false);
			const timer = waitMs === undefined ? undefined : setTimeout(() => finish(false), Math.max(0, waitMs));
			timer?.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			job.done.then(() => finish(true));
		});
	}

	/** Kill running jobs and forget all jobs for a session boundary. */
	reset(reason: "session" | "tree" | "shutdown"): void {
		const jobs = [...this.jobs.values()];
		this.jobs.clear();
		this._generation++;
		this.touch();
		for (const job of jobs) {
			if (!job.settled) {
				// Detach before killing so late output, close and force timers cannot
				// touch a later branch's revision or emit events into its activity.
				job.detached = true;
				job.onComplete = undefined;
				try { job.capture?.discard(); } catch { /* still reap the process */ }
				job.capture = undefined;
				this.requestStop(job, reason, true);
			}
			this.options.onEvent?.({ id: job.summary.id, kind: "removed", job: this.summary(job), reason });
		}
	}

	private makeRoom(): void {
		while (this.jobs.size >= this.options.maxJobs) {
			const oldest = [...this.jobs.values()].find(job => job.settled);
			if (!oldest) throw new Error(`Too many tracked jobs (maximum ${this.options.maxJobs}). Stop or wait for one to finish.`);
			this.jobs.delete(oldest.summary.id);
			this.touch();
			this.options.onEvent?.({ id: oldest.summary.id, kind: "removed", job: this.summary(oldest), reason: "evicted" });
		}
	}

	private requestStop(job: Job, reason: StopReason, immediate = false): void {
		if (job.settled) return;
		if (reason !== "timeout") job.watch = undefined;
		if (!job.summary.stopReason) job.summary.stopReason = reason;
		job.summary.stopping = true;
		if (immediate) {
			signalGroup(job.summary.pid, job.child, "SIGKILL");
			this.scheduleForce(job, 600);
			return;
		}
		if (job.killTimer || job.forceTimer) return;
		signalGroup(job.summary.pid, job.child, "SIGTERM");
		job.killTimer = setTimeout(() => {
			if (job.settled) return;
			signalGroup(job.summary.pid, job.child, "SIGKILL");
			this.scheduleForce(job, 600);
		}, this.options.killGraceMs);
		job.killTimer.unref?.();
	}

	private scheduleForce(job: Job, delayMs: number): void {
		if (job.forceTimer || job.settled) return;
		job.forceTimer = setTimeout(() => this.finalize(job, true), delayMs);
		job.forceTimer.unref?.();
	}

	private finalize(job: Job, forced = false): void {
		if (job.settled) return;
		job.settled = true;
		job.buffer.end();
		clearTimeout(job.runtimeTimer);
		clearTimeout(job.killTimer);
		clearTimeout(job.exitTimer);
		clearTimeout(job.forceTimer);
		if (!job.exited || forced) {
			// Reap stragglers in the process group, including when a forced finalize
			// outlives a process that refused to exit.
			signalGroup(job.summary.pid, job.child, "SIGKILL");
		}
		job.summary.stopping = false;
		job.summary.endedAt = this.options.now();
		if (job.summary.stopReason === "timeout") job.summary.status = "timed_out";
		else if (job.summary.stopReason) job.summary.status = "stopped";
		else if (job.summary.exitCode === 0 && !job.summary.signal) job.summary.status = "done";
		else job.summary.status = "failed";
		job.child = undefined;
		try {
			const ref = job.capture?.finish();
			if (ref) job.summary.artifact = ref;
		} catch { /* the local log remains available */ }
		job.capture = undefined;
		job.resolveDone();
		if (!job.detached) {
			this.touch();
			// Publish a detached, bounded receipt before any listener can evict
			// this entry. App-level callbacks are never attached to manual jobs.
			const complete = job.onComplete;
			job.onComplete = undefined;
			if (complete) {
				const receipt = tail({ job: this.summary(job), ...job.buffer.snapshot() }, {
					maxLines: job.summary.status === "done" ? 5 : 20, maxBytes: 3000,
				});
				try { complete(receipt); }
				catch { /* a failed observer must not prevent exit notification */ }
			}
			const watch = job.watch;
			job.watch = undefined;
			const status = job.summary.status;
			const matched = watch && status !== "stopped" &&
				(watch.trigger === "exit" || (watch.trigger === "failure" && status !== "done"));
			const notified = matched && this.deliver(watch, status);
			this.options.onEvent?.({ id: job.summary.id, kind: "settled", job: this.summary(job), ...(notified && { notified }) });
		}
	}

	private summary(job: Job): JobSummary {
		const now = job.summary.endedAt ?? this.options.now();
		const info = job.buffer.info();
		return {
			...job.summary,
			durationMs: Math.max(0, now - job.summary.startedAt),
			outputLines: info.lines,
			outputTruncated: info.truncated,
		};
	}
}
