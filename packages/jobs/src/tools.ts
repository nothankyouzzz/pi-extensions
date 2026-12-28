import type { ExtensionToolContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { jobHeader, jobListText, jobStartMessage, jobStopMessage, statusLabel } from "./format.ts";
import { commandProblem, cwdProblem, type JobManager, type JobSummary } from "./manager.ts";

export const startParameters = Type.Object({
	command: Type.String({
		minLength: 1,
		maxLength: 4_096,
		description: "Shell command to run in the background. The user must confirm this exact command and the current working directory in the Pi TUI before it starts.",
	}),
}, { additionalProperties: false });

export const listParameters = Type.Object({}, { additionalProperties: false });

export const readParameters = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64, description: "Job id from monitor_start or monitor_list." }),
	max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "How many recent output lines to return (default 120)." })),
	wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 30_000, description: "Wait up to this many milliseconds for the job to finish before returning (default 0)." })),
}, { additionalProperties: false });

export const stopParameters = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64, description: "Job id to stop. Requires user confirmation in the Pi TUI." }),
}, { additionalProperties: false });

export type StartInput = Static<typeof startParameters>;
export type ReadInput = Static<typeof readParameters>;
export type StopInput = Static<typeof stopParameters>;

export interface StartDetails {
	started: boolean;
	reason?: "declined" | "cancelled";
	job?: JobSummary;
}

export interface ListDetails {
	jobs: JobSummary[];
}

export interface ReadDetails {
	job: JobSummary;
	omitted_lines: number;
	truncated: boolean;
}

export interface StopDetails {
	stopped: boolean;
	reason?: "declined" | "cancelled" | "not_running" | "finished";
	job?: JobSummary;
}

function invalid(name: string, schema: TSchema, args: unknown): void {
	const [error] = Value.Errors(schema, args);
	if (error) throw new Error(`${name} ${error.instancePath || "input"}: ${error.message}`);
}

function result<T>(details: T, text: string) {
	return { content: [{ type: "text" as const, text }], details };
}

function toolText(text: string, expanded = false) {
	const component = expanded ? new Text(text, 0, 0) : new TruncatedText(text, 0, 0);
	return {
		invalidate: () => component.invalidate(),
		render: (width: number) => width >= 2 ? component.render(width) : width === 1 ? ["…"] : [],
	};
}

function title(text: string, theme: Theme): string {
	return theme.fg("toolTitle", theme.bold(text));
}

function combined(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	if (a && b) return AbortSignal.any([a, b]);
	return a ?? b;
}

function requirePolicy(ctx: ExtensionToolContext, action: "start" | "stop"): void {
	if (isWorker()) throw new Error("Background jobs are not available to workers.");
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new Error(`Background jobs can only ${action === "start" ? "be started" : "be stopped"} from the interactive Pi TUI.`);
	}
	if (!ctx.isProjectTrusted()) throw new Error("Trust this project with /trust in Pi before using background jobs.");
}

function readText(read: NonNullable<ReturnType<JobManager["read"]>>, waitedMs: number, interrupted: boolean): string {
	const lines = [`${jobHeader(read.job)}`, `Command: ${plainLine(read.job.command)}`, `Directory: ${plainLine(read.job.cwd)}`];
	if (waitedMs > 0 && read.job.status === "running") {
		lines.push(interrupted ? "Wait cancelled; the job is still running." : `Still running after ${waitedMs}ms.`);
	}
	lines.push("Output:");
	if (!read.lines.length) lines.push(read.job.status === "running" ? "(no output yet)" : "(no output)");
	else {
		if (read.omittedLines > 0) lines.push(`[${read.omittedLines} earlier lines omitted]`);
		lines.push(...read.lines);
	}
	return lines.join("\n");
}

export function createJobTools(manager: JobManager, options: { onContext?: (ctx: ExtensionToolContext) => void } = {}) {
	const start: ToolDefinition<typeof startParameters, StartDetails> = {
		name: "monitor_start",
		label: "Start background job",
		description: "Start a local background shell job in the current working directory. Requires a trusted project and the user's confirmation of the exact command and directory in the Pi TUI; non-interactive and worker launches are refused. Starting a job does not arm a model wake. Use monitor_list for status, monitor_read with wait_ms to wait briefly and read bounded output, or monitor_stop to stop it. Do not pass secrets in the command.",
		promptSnippet: "Start a confirmed local background job; read it with monitor_read",
		promptGuidelines: [
			"monitor_start always asks the user to confirm the exact command and working directory in the Pi TUI before starting.",
			"Background jobs do not wake the model by default. Use monitor_list or monitor_read wait_ms.",
		],
		executionMode: "sequential",
		parameters: startParameters,
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("monitor_start", startParameters, args);
			requirePolicy(ctx, "start");
			const command = args.command;
			const cwd = ctx.cwd;
			const commandIssue = commandProblem(command);
			if (commandIssue) throw new Error(commandIssue);
			const cwdIssue = cwdProblem(cwd);
			if (cwdIssue) throw new Error(cwdIssue);
			const generation = manager.generation;
			const abort = combined(signal, ctx.signal);
			if (abort?.aborted) return result<StartDetails>({ started: false, reason: "cancelled" }, "Background job not started: cancelled.");
			let confirmed = false;
			try {
				confirmed = await ctx.ui.confirm("Start background job?", jobStartMessage(command, cwd), abort ? { signal: abort } : undefined);
			} catch (error) {
				if (abort?.aborted) return result<StartDetails>({ started: false, reason: "cancelled" }, "Background job not started: cancelled.");
				throw error;
			}
			if (abort?.aborted) return result<StartDetails>({ started: false, reason: "cancelled" }, "Background job not started: cancelled.");
			if (!confirmed) return result<StartDetails>({ started: false, reason: "declined" }, "Background job not started: the user declined the confirmation.");
			if (manager.generation !== generation || ctx.cwd !== cwd || !ctx.hasUI) {
				return result<StartDetails>({ started: false, reason: "cancelled" }, "Background job not started: the session changed while waiting for confirmation.");
			}
			if (!ctx.isProjectTrusted()) throw new Error("Trust this project with /trust in Pi before using background jobs.");
			if (ctx.mode !== "tui") throw new Error("Background jobs can only be started from the interactive Pi TUI.");
			const job = manager.start(command, cwd, generation);
			return result<StartDetails>(
				{ started: true, job },
				`Started background job ${job.id}. Use monitor_read with id "${job.id}" to wait for status or output.`,
			);
		},
		renderCall(args, theme) {
			const command = typeof args?.command === "string" ? plainLine(args.command) : "";
			return toolText(title("monitor_start ", theme) + theme.fg("muted", command));
		},
		renderResult({ details, content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const line = text.split("\n", 1)[0] ?? "";
			const tone = details?.started ? "success" : "muted";
			return toolText(theme.fg(tone, plainLine(line)));
		},
	};

	const list: ToolDefinition<typeof listParameters, ListDetails> = {
		name: "monitor_list",
		label: "List background jobs",
		description: "List local background jobs started in this session with their status, duration, exit information and command. Does not send the job logs or wake the model.",
		promptSnippet: "List local background jobs and their status",
		parameters: listParameters,
		async execute(_id, args, _signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("monitor_list", listParameters, args);
			if (isWorker()) throw new Error("Background jobs are not available to workers.");
			const jobs = manager.list();
			return result<ListDetails>({ jobs }, jobListText(jobs));
		},
		renderCall(_args, theme) {
			return toolText(title("monitor_list", theme));
		},
		renderResult({ details, content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const count = details?.jobs?.length ?? 0;
			const running = details?.jobs?.filter(job => job.status === "running").length ?? 0;
			const line = count ? `${count} job${count === 1 ? "" : "s"} · ${running} running` : "No background jobs";
			return toolText(theme.fg("muted", line));
		},
	};

	const read: ToolDefinition<typeof readParameters, ReadDetails> = {
		name: "monitor_read",
		label: "Read background job",
		description: "Read bounded recent output and status for a background job. Set wait_ms (0–30000) to wait for the job to finish before returning; a timeout returns the current status without stopping the job or waking the model.",
		promptSnippet: "Read a background job's status and recent output, optionally waiting briefly",
		parameters: readParameters,
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("monitor_read", readParameters, args);
			if (isWorker()) throw new Error("Background jobs are not available to workers.");
			if (!manager.get(args.id)) throw new Error(`Unknown job id: ${args.id}. Use monitor_list to see active jobs.`);
			const waitMs = args.wait_ms ?? 0;
			const abort = combined(signal, ctx.signal);
			if (waitMs > 0) await manager.waitForSettle(args.id, waitMs, abort);
			const current = manager.read(args.id, { maxLines: args.max_lines ?? 120, maxBytes: 24_000 });
			if (!current) throw new Error(`Unknown job id: ${args.id}. Use monitor_list to see active jobs.`);
			const interrupted = !!abort?.aborted && current.job.status === "running" && waitMs > 0;
			const text = readText(current, waitMs, interrupted);
			return result<ReadDetails>({ job: current.job, omitted_lines: current.omittedLines, truncated: current.truncated }, text);
		},
		renderCall(args, theme) {
			const id = typeof args?.id === "string" ? plainLine(args.id) : "";
			const wait = typeof args?.wait_ms === "number" && args.wait_ms > 0 ? ` wait ${args.wait_ms}ms` : "";
			return toolText(title("monitor_read ", theme) + theme.fg("muted", id + wait));
		},
		renderResult({ content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const line = text.split("\n", 1)[0] ?? "";
			return toolText(theme.fg("muted", plainLine(line)));
		},
	};

	const stop: ToolDefinition<typeof stopParameters, StopDetails> = {
		name: "monitor_stop",
		label: "Stop background job",
		description: "Stop a running background job after the user confirms it in the Pi TUI. Sends SIGTERM to the job's process group, then SIGKILL if it does not exit.",
		promptSnippet: "Stop a background job with user confirmation",
		executionMode: "sequential",
		parameters: stopParameters,
		async execute(_id, args, signal, _update, ctx) {
			options.onContext?.(ctx);
			invalid("monitor_stop", stopParameters, args);
			requirePolicy(ctx, "stop");
			const job = manager.get(args.id);
			if (!job) throw new Error(`Unknown job id: ${args.id}. Use monitor_list to see active jobs.`);
			if (job.status !== "running") {
				return result<StopDetails>({ stopped: false, reason: "not_running", job }, `Job ${job.id} is already ${statusLabel(job)}.`);
			}
			const abort = combined(signal, ctx.signal);
			if (abort?.aborted) return result<StopDetails>({ stopped: false, reason: "cancelled", job }, `Job ${job.id} was not stopped: cancelled.`);
			const generation = manager.generation;
			let confirmed = false;
			try {
				confirmed = await ctx.ui.confirm(`Stop background job ${job.id}?`, jobStopMessage(job), abort ? { signal: abort } : undefined);
			} catch (error) {
				if (abort?.aborted) return result<StopDetails>({ stopped: false, reason: "cancelled", job }, `Job ${job.id} was not stopped: cancelled.`);
				throw error;
			}
			if (abort?.aborted) return result<StopDetails>({ stopped: false, reason: "cancelled", job }, `Job ${job.id} was not stopped: cancelled.`);
			if (!confirmed) return result<StopDetails>({ stopped: false, reason: "declined", job }, `Job ${job.id} was not stopped: the user declined.`);
			if (manager.generation !== generation) {
				return result<StopDetails>({ stopped: false, reason: "cancelled", job }, `Job ${job.id} was not stopped: the session changed while waiting for confirmation.`);
			}
			const before = manager.get(job.id);
			if (!before || before.status !== "running") {
				const final = before ?? job;
				return result<StopDetails>({ stopped: false, reason: "not_running", job: final }, `Job ${job.id} is already ${statusLabel(final)}.`);
			}
			await manager.stop(job.id, "user");
			const final = manager.get(job.id) ?? before;
			if (final.status === "stopped") {
				return result<StopDetails>({ stopped: true, job: final }, `Stopped background job ${job.id}.`);
			}
			return result<StopDetails>({ stopped: false, reason: "finished", job: final }, `Job ${job.id} ended as ${statusLabel(final)} before it could be stopped.`);
		},
		renderCall(args, theme) {
			const id = typeof args?.id === "string" ? plainLine(args.id) : "";
			return toolText(title("monitor_stop ", theme) + theme.fg("muted", id));
		},
		renderResult({ details, content }, { expanded }, theme) {
			const text = content[0]?.type === "text" ? content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const line = text.split("\n", 1)[0] ?? "";
			return toolText(theme.fg(details?.stopped ? "success" : "muted", plainLine(line)));
		},
	};

	return { start, list, read, stop };
}
