import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { offerActivityPanel, publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { commandProblem, cwdProblem, type JobManager } from "./manager.ts";
import { jobDialog } from "./format.ts";

const usage = "Usage: /loop every <5s–1h> <1–20 runs> <command> · /loop status · /loop cancel";
const lifetime = 60 * 60 * 1000;
const budget = "No Pi model calls. The command itself can incur costs.";
type Rule = { decision: "allow" | "ask" | "deny"; reason: string };
type Check = (ctx: ExtensionCommandContext) => Rule;
type Batch = {
	cwd: string; generation: number; count: number; total: number; deadline: number;
	timer?: ReturnType<typeof setTimeout>; job?: string; next?: number;
};

export function parseLoop(args: string) {
	const match = /^every\s+(\d+)([smh])\s+(\d+)\s+([\s\S]+)$/.exec(args);
	if (!match) return;
	const delay = Number(match[1]) * (match[2] === "h" ? lifetime : match[2] === "m" ? 60000 : 1000);
	const total = Number(match[3]);
	if (delay < 5000 || delay > lifetime || total < 1 || total > 20 || (total - 1) * delay >= lifetime) return;
	return { delay, total, command: match[4] };
}

/** One finite TUI-approved batch. There is never a timer while a job is running.
 * Invalidating the batch object also invalidates any pending confirmation/completion. */
export function registerLoop(pi: ExtensionAPI, manager: JobManager) {
	let active: Batch | undefined;

	function status() {
		if (!active) return "No active loop. " + usage;
		const { count, total, deadline, next, job } = active;
		const state = next ? "next " + new Date(next).toLocaleTimeString() : job ? "running " + job : "waiting for approval";
		return `Loop · ${count}/${total} started · ${state} · no starts after ${new Date(deadline).toLocaleTimeString()} or on failure. ${budget}`;
	}

	function clear() {
		if (active?.timer) clearTimeout(active.timer);
		active = undefined;
	}

	function report(state: "running" | "done" | "failed", detail: string) {
		publishActivity(pi, { source: "loop", id: "batch", label: "Scheduled jobs", state, detail, notified: state !== "running" });
	}

	function blocked(ctx: ExtensionCommandContext, batch: Batch) {
		if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.isProjectTrusted() || manager.generation !== batch.generation ||
			ctx.cwd !== batch.cwd || cwdProblem(batch.cwd)) return "A live trusted TUI in the approved directory is required.";
		let check: Check | undefined;
		pi.events.emit("pi.job-permission.v1", (offer: Check) => { check ??= offer; });
		if (check) {
			const rule = check(ctx);
			if (rule.decision !== "allow") return plainLine(rule.reason) + " · Automatic runs require permission without a per-run prompt.";
		}
	}

	offerActivityPanel(pi, "loop", async ctx => { ctx.ui.notify(status(), "info"); });
	pi.registerCommand("loop", {
		description: "Schedule bounded background jobs · /loop every 30s 3 <command> · /loop [status|cancel]",
		async handler(raw, ctx) {
			const args = raw.trim();
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				if (ctx.hasUI) ctx.ui.notify("Scheduling requires the interactive Pi TUI.", "warning");
				return;
			}
			if (!args || args === "status") return ctx.ui.notify(status(), "info");
			function finish(reason: string, failed = false) {
				clear();
				report(failed ? "failed" : "done", reason);
				ctx.ui.notify(reason, failed ? "warning" : "info");
			}
			if (args === "cancel") {
				if (!active) return ctx.ui.notify("No active loop.", "info");
				const job = active.job;
				return finish("Loop cancelled. No further runs." + (job ? ` Current job continues; /jobs stop ${job} to stop it.` : ""));
			}
			if (active) return ctx.ui.notify("Already scheduled. " + status(), "warning");
			const plan = parseLoop(args);
			if (!plan) return ctx.ui.notify(usage + " · All starts must fit within 1 hour.", "warning");
			const { delay, total, command } = plan;
			const batch: Batch = { cwd: ctx.cwd, generation: manager.generation, total, count: 0, deadline: Date.now() + lifetime };
			const issue = commandProblem(command) ?? blocked(ctx, batch);
			if (issue) return ctx.ui.notify(issue, "warning");
			active = batch;

			async function run() {
				if (active !== batch) return;
				try {
					const refusal = blocked(ctx, batch);
					if (refusal) return finish("Loop stopped: " + refusal, true);
					if (Date.now() >= batch.deadline) return finish("Loop expired. No further runs.");
					batch.next = undefined;
					const job = manager.start(command, batch.cwd, batch.generation);
					batch.count++;
					batch.job = job.id;
					report("running", status());
					const result = await manager.completion(job.id);
					if (active !== batch) return;
					batch.job = undefined;
					if (result?.status !== "done" || result.exitCode !== 0) return finish(`Loop stopped at ${job.id}: ${result?.status ?? "unavailable"}.`, true);
					if (batch.count === batch.total) return finish(`Loop completed: ${batch.total}/${batch.total} jobs succeeded.`);
					batch.next = Date.now() + delay;
					if (batch.next >= batch.deadline) return finish("Loop expired before its next run.");
					batch.timer = setTimeout(() => void run(), delay);
					batch.timer.unref?.();
					report("running", status());
				} catch {
					if (active === batch) finish("Loop stopped. Check /jobs and project permissions.", true);
				}
			}

			let accepted = false;
			try {
				accepted = await ctx.ui.confirm("Schedule local jobs?", [
					jobDialog({ command, cwd: batch.cwd }), "",
					`Run now, then wait ${delay / 1000}s after each success. At most ${total} runs.`,
					"No new starts after 1 hour, failure, cancellation, branch change or reload. Each job has a 30-minute timeout.",
					"Use /loop cancel to prevent future runs. " + budget,
				].join("\n"), { signal: ctx.signal });
			} finally {
				if (active === batch && (!accepted || ctx.signal?.aborted)) clear();
			}
			if (active !== batch) return;
			batch.deadline = Date.now() + lifetime;
			ctx.ui.notify("Approved. /loop status for progress · /loop cancel to prevent further starts.", "info");
			void run();
		},
	});
	return clear;
}
