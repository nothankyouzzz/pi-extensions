import type { ExtensionToolContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isWorker, type ArtifactSink } from "@nothankyouzzz/pi-contracts";
import { plainLine, toolResult, toolText } from "@nothankyouzzz/pi-kit/extension";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { jobHeader, jobLine, jobListText, statusLabel } from "./format.ts";
import { tail, type JobManager, type JobSummary } from "./manager.ts";
import type { jobInbox } from "./delivery.ts";

export const startParameters = Type.Object({
	command: Type.String({
		minLength: 1,
		maxLength: 4_096,
		description: "Non-interactive shell command to run in the current directory. Do not include secrets.",
	}),
	timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800, description: "Runtime limit in seconds (default 1800)." })),
}, { additionalProperties: false });

const id = Type.String({ minLength: 1, maxLength: 64, description: "Job ID from job_start." });
export const statusParameters = Type.Object({
	id: Type.Optional(id),
	lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Output lines per job (default 120 for one job)." })),
	wait: Type.Optional(Type.Boolean({ description: "Wait for one job or all currently running jobs. Cancelling the wait leaves jobs running." })),
}, { additionalProperties: false });
export const stopParameters = Type.Object({ id }, { additionalProperties: false });

export interface StartDetails {
	started: boolean;
	reason?: "cancelled";
	job?: JobSummary;
}

type StatusDetails = { jobs: JobSummary[] } | { job: JobSummary; omitted_lines: number; truncated: boolean };

export interface StopDetails {
	stopped: boolean;
	reason?: "cancelled" | "not_running" | "finished";
	job?: JobSummary;
}

function invalid(name: string, schema: TSchema, args: unknown): void {
	const [error] = Value.Errors(schema, args);
	if (error) throw new Error(`${name} ${error.instancePath || "input"}: ${error.message}`);
}

const summarySchema = Type.Object({
	id: Type.String(), status: Type.String(), exitCode: Type.Union([Type.Integer(), Type.Null()]),
	durationMs: Type.Number(), signal: Type.Union([Type.String(), Type.Null()]),
	artifact: Type.Optional(Type.Object({ id: Type.String(), bytes: Type.Integer(), truncated: Type.Boolean() })),
	artifactState: Type.Optional(Type.String()),
	output: Type.Optional(Type.String()), omittedLines: Type.Optional(Type.Integer()), truncated: Type.Optional(Type.Boolean()),
});

function summary(job: JobSummary) {
	const { id, status, exitCode, durationMs, signal, artifact } = job;
	return { id, status, exitCode, durationMs, signal, ...(artifact && { artifact }),
		...(job.artifactState && { artifactState: job.artifactState }) };
}

function result<T extends StartDetails | StopDetails | { jobs: JobSummary[] }>(details: T, text: string) {
	if ("jobs" in details) return toolResult(text, { jobs: details.jobs.map(summary) }, details);
	const state = { status: details.job?.status ?? "cancelled", ...(details.job && { id: details.job.id }),
		...(details.reason && { reason: details.reason }) };
	if ("started" in details) return toolResult(text, { ...state, started: details.started }, details);
	return toolResult(text, { ...state, stopped: details.stopped }, details);
}

function title(text: string, theme: Theme): string {
	return theme.fg("toolTitle", theme.bold(text));
}

function combined(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	if (a && b) return AbortSignal.any([a, b]);
	return a ?? b;
}

// Pi's tool_call hooks decide permissions. Jobs enforces its own execution context.
function requireInteractive(ctx: ExtensionToolContext, action: "start" | "stop"): void {
	if (isWorker()) throw new Error("Background jobs are not available to workers.");
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new Error(`Background jobs can only ${action === "start" ? "be started" : "be stopped"} from the interactive Pi TUI.`);
	}
	if (!ctx.isProjectTrusted()) throw new Error("Trust this project with /trust in Pi before using background jobs.");
}

function readText(read: NonNullable<ReturnType<JobManager["read"]>>, interrupted: boolean, group: boolean): string {
	const lines = group ? [jobLine(read.job)] : [jobHeader(read.job), `Command: ${plainLine(read.job.command)}`, `Directory: ${plainLine(read.job.cwd)}`];
	if (interrupted && read.job.status === "running") lines.push("Wait cancelled; the job is still running.");
	lines.push("Output:");
	if (!read.lines.length) lines.push(read.job.status === "running" ? "(no output yet)" : "(no output)");
	else {
		if (read.omittedLines > 0) lines.push(`[${read.omittedLines} earlier lines omitted]`);
		lines.push(...read.lines);
	}
	return lines.join("\n");
}

export function createJobTools(manager: JobManager, options: {
	capture?: (id: string) => ArtifactSink | undefined;
	inbox?: ReturnType<typeof jobInbox>;
	present?: (job: JobSummary) => JobSummary;
	onContext?: (ctx: ExtensionToolContext) => void;
} = {}) {
	const present = options.present ?? (job => job);
	const start: ToolDefinition<typeof startParameters, StartDetails> = {
		name: "job_start",
		label: "Start background job",
		description: "Start a background shell command in the session directory. Trusted interactive Pi only, not workers. Returns an ID immediately. Results arrive automatically during work or on the next prompt, without waking an idle session.",
		promptSnippet: "Run a long local command while continuing independent work",
		promptGuidelines: [
			"Prefer job_start for long builds, tests or analysis when independent work remains. Keep the job's inputs stable; use bash for quick commands.",
		],
		executionMode: "sequential",
		parameters: startParameters,
		outputSchema: Type.Object({ started: Type.Boolean(), id: Type.Optional(id), status: Type.String(), reason: Type.Optional(Type.String()) }),
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("job_start", startParameters, args);
			requireInteractive(ctx, "start");
			if (signal?.aborted || ctx.signal?.aborted) {
				return result<StartDetails>({ started: false, reason: "cancelled" }, "Background job not started: cancelled.");
			}
			const job = manager.launch(args.command, ctx.cwd, {
				timeoutMs: args.timeout === undefined ? undefined : args.timeout * 1000,
				capture: options.capture, onComplete: options.inbox?.complete,
			});
			return result<StartDetails>(
				{ started: true, job },
				`Started background job ${job.id}. Results will be delivered automatically.`,
			);
		},
		renderCall(args, theme) {
			const command = typeof args?.command === "string" ? plainLine(args.command) : "";
			return toolText(title("job_start ", theme) + theme.fg("muted", command));
		},
		renderResult({ details, content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const line = text.split("\n", 1)[0] ?? "";
			const tone = details?.started ? "success" : "muted";
			return toolText(theme.fg(tone, plainLine(line)));
		},
	};

	const status: ToolDefinition<typeof statusParameters, StatusDetails> = {
		name: "job_status",
		label: "Background jobs",
		description: "List jobs or read a job's status and bounded output by ID. With wait=true and no ID, wait for the current jobs and return their results.",
		promptSnippet: "Inspect or await background jobs",
		promptGuidelines: ["Use job_status with wait=true when blocked on results instead of polling. Check exit status before reporting success."],
		parameters: statusParameters,
		outputSchema: Type.Union([summarySchema, Type.Object({ jobs: Type.Array(summarySchema) })]),
		executionMode: "sequential",
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("job_status", statusParameters, args);
			if (isWorker()) throw new Error("Background jobs are not available to workers.");
			if (!args.id && !args.wait && !args.lines) {
				const jobs = manager.list().map(present);
				return result({ jobs }, jobListText(jobs));
			}
			const ids = args.id ? [args.id] : manager.list().filter(job => !args.wait || job.status === "running").map(job => job.id);
			if (!args.id && args.wait) {
				ids.push(...(options.inbox?.ids() ?? []));
				// IDs follow submission order, even after eviction or out-of-order exits.
				ids.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
			}
			if (!ids.length) return result({ jobs: [] }, args.wait ? "No outstanding jobs." : "No background jobs.");
			const abort = combined(signal, ctx.signal);
			const generation = manager.generation;
			if (args.wait) await Promise.all(ids.map(id => manager.waitForSettle(id, undefined, abort)));
			if (manager.generation !== generation) throw new Error("Job session changed.");
			const limits = { maxLines: args.lines ?? (args.id ? 120 : 20), maxBytes: Math.floor(24_000 / ids.length) };
			const reads = ids.map(id => {
				const receipt = options.inbox?.read(id);
				const read = manager.read(id, limits) ?? (receipt && tail(receipt, limits));
				if (!read) throw new Error(`Unknown job id: ${id}. Use job_status to list jobs.`);
				return { ...read, job: present(read.job) };
			});
			for (const { job } of reads) {
				if (!abort?.aborted && job.status !== "running") options.inbox?.consume(job.id);
			}
			const text = reads.map(read => readText(read, !!abort?.aborted, reads.length > 1)).join("\n\n");
			const data = reads.map(r => ({ ...summary(r.job), output: r.lines.join("\n"), truncated: r.truncated, omittedLines: r.omittedLines }));
			const first = reads[0];
			return args.id ? toolResult(text, data[0], { job: first.job, omitted_lines: first.omittedLines, truncated: first.truncated })
				: toolResult(text, { jobs: data }, { jobs: reads.map(r => r.job) });
		},
		renderCall(args, theme) {
			const id = typeof args?.id === "string" ? plainLine(args.id) : "";
			return toolText(title("job_status ", theme) + theme.fg("muted", id + (args?.wait ? " wait" : "")));
		},
		renderResult({ content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			return toolText(theme.fg("muted", plainLine(text.split("\n", 1)[0] ?? "")));
		},
	};

	const stop: ToolDefinition<typeof stopParameters, StopDetails> = {
		name: "job_stop",
		label: "Stop background job",
		description: "Stop a running background job in trusted interactive Pi. Sends SIGTERM to the job's process group, then SIGKILL if it does not exit.",
		promptSnippet: "Stop a running job and its child processes",
		executionMode: "sequential",
		parameters: stopParameters,
		outputSchema: Type.Object({ stopped: Type.Boolean(), id, status: Type.String(), reason: Type.Optional(Type.String()) }),
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("job_stop", stopParameters, args);
			requireInteractive(ctx, "stop");
			const job = manager.get(args.id);
			if (!job) throw new Error(`Unknown job id: ${args.id}. Use job_status to see active jobs.`);
			if (job.status !== "running") {
				return result<StopDetails>({ stopped: false, reason: "not_running", job: present(job) }, `Job ${job.id} is already ${statusLabel(job)}.`);
			}
			if (signal?.aborted || ctx.signal?.aborted) {
				return result<StopDetails>({ stopped: false, reason: "cancelled", job }, `Job ${job.id} was not stopped: cancelled.`);
			}
			await manager.stop(job.id, "tool");
			const final = manager.get(job.id);
			if (!final) throw new Error("Job session changed.");
			if (final.status === "stopped") {
				options.inbox?.consume(job.id);
				return result<StopDetails>({ stopped: true, job: present(final) }, `Stopped background job ${job.id}.`);
			}
			return result<StopDetails>({ stopped: false, reason: "finished", job: present(final) }, `Job ${job.id} ended as ${statusLabel(final)} before it could be stopped.`);
		},
		renderCall(args, theme) {
			const id = typeof args?.id === "string" ? plainLine(args.id) : "";
			return toolText(title("job_stop ", theme) + theme.fg("muted", id));
		},
		renderResult({ details, content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const line = text.split("\n", 1)[0] ?? "";
			return toolText(theme.fg(details?.stopped ? "success" : "muted", plainLine(line)));
		},
	};

	return { start, status, stop };
}
