import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerActivityPanel, publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { offerCheckRunner } from "@nothankyouzzz/pi-contracts/checks";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { branchScope, offerWork, service, showError, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { activityDetail, activityState, jobListText, jobStartMessage, jobStopMessage, statusLabel } from "./format.ts";
import { commandProblem, cwdProblem, JobManager, type JobEvent } from "./manager.ts";
import { createJobsPanel } from "./panel.ts";
import { registerLoop } from "./loop.ts";
import { watchCommand } from "./watch.ts";
import { jobInbox, presentJob } from "./delivery.ts";
import { createJobTools } from "./tools.ts";

function announce(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

export default function jobs(pi: ExtensionAPI) {
	if (isWorker()) return;

	let currentCtx: ExtensionContext | undefined;
	let lastStatusText: string | undefined;
	const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
	function rememberContext(ctx: ExtensionContext) {
		if (interactive(ctx)) currentCtx = ctx;
	}
	function publishStatus(ctx = currentCtx) {
		if (!ctx || !interactive(ctx)) return;
		currentCtx = ctx;
		const count = manager.runningCount();
		const text = count ? `jobs ${count}` : undefined;
		if (text === lastStatusText) return;
		lastStatusText = text;
		statusline.publish(ctx, "jobs", text);
	}
	function resetFor(reason: "session" | "tree" | "shutdown", ctx?: ExtensionContext) {
		if (ctx && interactive(ctx)) currentCtx = ctx;
		else if (ctx) {
			currentCtx = undefined;
			lastStatusText = undefined;
		}
		cancelLoop();
		inbox.reset();
		manager.reset(reason);
		if (ctx) publishStatus(ctx);
		else publishStatus();
	}

	const manager = new JobManager({
		onEvent(event: JobEvent) {
			if (pi.events) {
				const detail = activityDetail(event.job, event.kind, event.reason);
				publishActivity(pi, {
					source: "jobs",
					id: event.job.id,
					label: `Background job ${event.job.id}`,
					state: activityState(event.job, event.kind),
					...(event.notified && { notified: true }),
					...(detail ? { detail } : {}),
				});
			}
			publishStatus();
		},
	});

	const inbox = jobInbox(pi);
	offerWork(pi, "jobs", () => manager.hasRunning());
	const cancelLoop = registerLoop(pi, manager);
	branchScope(pi, (ctx, reason) => {
		resetFor(reason, ctx);
		if (reason === "shutdown") currentCtx = undefined;
	});

	const tools = createJobTools(manager, {
		onContext: rememberContext, inbox, present: job => presentJob(pi, job),
		capture: id => service(pi, "pi.artifacts.capture.v1")?.("job_status", id),
	});
	pi.registerTool(tools.start);
	pi.registerTool(tools.status);
	pi.registerTool(tools.stop);

	async function openPanel(ctx: ExtensionCommandContext, initial?: { view?: "list" | "log"; id?: string }) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			announce(ctx, jobListText(manager.list().map(job => presentJob(pi, job))));
			return;
		}
		await ctx.ui.custom<void>((tui, theme, keys, done) => createJobsPanel(manager, initial ?? {}, {
			theme,
			keys,
			height: () => Math.max(1, tui.terminal.rows - 2),
			redraw: () => tui.requestRender(),
			close: done,
		}), { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
	}

	async function startJob(command: string, ctx: ExtensionCommandContext, beforeStart?: () => Promise<void>) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			announce(ctx, "Starting a background job requires the interactive Pi TUI.", "warning");
			return;
		}
		if (!ctx.isProjectTrusted()) {
			announce(ctx, "Trust this project with /trust in Pi before starting background jobs.", "error");
			return;
		}
		if (!command.trim()) {
			announce(ctx, "Usage: /jobs start <command>", "warning");
			return;
		}
		const commandIssue = commandProblem(command);
		if (commandIssue) {
			announce(ctx, commandIssue, "warning");
			return;
		}
		const cwd = ctx.cwd;
		const cwdIssue = cwdProblem(cwd);
		if (cwdIssue) {
			announce(ctx, cwdIssue, "warning");
			return;
		}
		const generation = manager.generation;
		const signal = ctx.signal;
		let confirmed = false;
		try {
			const preview = jobStartMessage(command, cwd);
			const scope = "Goal will fingerprint Git HEAD, the index and non-ignored files under this directory before and after the check. Only digests are retained locally.";
			confirmed = await ctx.ui.confirm(beforeStart ? "Run a goal check?" : "Start background job?",
				beforeStart ? preview + "\n\n" + scope : preview, signal ? { signal } : undefined);
		} catch (error) {
			if (signal?.aborted) return;
			throw error;
		}
		if (signal?.aborted) return;
		if (!confirmed) {
			announce(ctx, "Background job not started: the user declined.", "info");
			return;
		}
		if (manager.generation !== generation || ctx.cwd !== cwd) {
			announce(currentCtx ?? ctx, "Background job not started: the session changed while waiting for confirmation.", "warning");
			return;
		}
		if (!ctx.isProjectTrusted() || ctx.mode !== "tui" || !ctx.hasUI) {
			announce(currentCtx ?? ctx, "Trust this project with /trust in Pi and use the interactive TUI before starting background jobs.", "error");
			return;
		}
		try {
			if (beforeStart) {
				await beforeStart();
				if (signal?.aborted || ctx.cwd !== cwd || !ctx.isProjectTrusted()) return;
			}
			const job = manager.start(command, cwd, generation);
			announce(ctx, `Started background job ${job.id}. Use /jobs ${job.id} to view its log or /jobs to list jobs.`, "info");
			return job.id;
		} catch (error) {
			if (signal?.aborted || manager.generation !== generation || ctx.cwd !== cwd) return;
			await showError(ctx, { title: "Jobs", summary: "Could not start the job.",
				recovery: "Check /jobs for running jobs and verify directory access before retrying.", error });
		}
	}

	offerCheckRunner(pi, async (ctx, command, beforeStart) => {
		const id = await startJob(command, ctx, beforeStart);
		return id ? { id, finished: manager.completion(id) } : undefined;
	});

	async function stopJob(id: string, ctx: ExtensionCommandContext) {
		if (!id) {
			announce(ctx, "Usage: /jobs stop <job id>", "warning");
			return;
		}
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			announce(ctx, "Stopping a background job requires the interactive Pi TUI.", "warning");
			return;
		}
		const job = manager.get(id);
		if (!job) {
			announce(ctx, `Unknown job id: ${plainLine(id)}.`, "error");
			return;
		}
		if (job.status !== "running") {
			announce(ctx, `Job ${job.id} is already ${statusLabel(job)}.`, "info");
			return;
		}
		const signal = ctx.signal;
		const generation = manager.generation;
		let confirmed = false;
		try {
			confirmed = await ctx.ui.confirm(`Stop background job ${job.id}?`, jobStopMessage(job), signal ? { signal } : undefined);
		} catch (error) {
			if (signal?.aborted) return;
			throw error;
		}
		if (signal?.aborted) return;
		if (!confirmed) {
			announce(ctx, `Job ${job.id} was not stopped.`, "info");
			return;
		}
		if (manager.generation !== generation) {
			announce(currentCtx ?? ctx, `Job ${job.id} was not stopped: the session changed while waiting for confirmation.`, "warning");
			return;
		}
		const current = manager.get(job.id);
		if (!current || current.status !== "running") {
			announce(ctx, `Job ${job.id} is already ${statusLabel(current ?? job)}.`, "info");
			return;
		}
		await manager.stop(job.id, "user");
		const final = manager.get(job.id) ?? current;
		if (final.status === "stopped") announce(ctx, `Stopped background job ${job.id}.`, "info");
		else announce(ctx, `Job ${job.id} ended as ${statusLabel(final)} before it could be stopped.`, "info");
	}

	offerActivityPanel(pi, "jobs", (ctx, id) => openPanel(ctx, { view: "log", id }));
	pi.registerCommand("jobs", {
		description: "Local background jobs · /jobs [list|start <command>|<id>|watch [--wake] <id> [exit|failure|match <text>]|unwatch <id>|stop <id>]",
		getArgumentCompletions(prefix) {
			const value = prefix.trimStart();
			if (/\s/.test(value)) {
				const [first, rest = ""] = value.split(/\s+/, 2);
				if (first !== "stop") return null;
				const jobs = manager.list().filter(job => job.id.startsWith(rest));
				return jobs.length ? jobs.map(job => ({ value: `stop ${job.id}`, label: job.id, description: statusLabel(job) })) : null;
			}
			const options = ["list", "start", "stop", "watch", "unwatch", ...manager.list().map(job => job.id)];
			const matches = options.filter(option => option.startsWith(value));
			if (!matches.length || (matches.length === 1 && matches[0] === value)) return null;
			return matches.map(option => ({ value: option, label: option }));
		},
		async handler(args, ctx) {
			rememberContext(ctx);
			const leading = args.trimStart();
			if (leading === "start" || (leading.startsWith("start") && /\s/.test(leading[5] ?? ""))) {
				await startJob(leading === "start" ? "" : leading.slice(6), ctx);
				return;
			}
			const arg = args.trim();
			if (/^(?:un)?watch(?:\s|$)/.test(arg)) return watchCommand(pi, manager, ctx, arg);
			if (!arg || arg === "list") return openPanel(ctx);
			if (arg === "stop") return stopJob("", ctx);
			if (arg.startsWith("stop ")) return stopJob(arg.slice(5).trim(), ctx);
			const job = manager.get(arg);
			if (job) return openPanel(ctx, { view: "log", id: job.id });
			announce(ctx, "Usage: /jobs [list|start <command>|stop <id>|<id>]", "warning");
		},
	});
}

export { JobManager } from "./manager.ts";
export { createJobTools } from "./tools.ts";
export { createJobsPanel } from "./panel.ts";
export { OutputBuffer } from "./output.ts";
