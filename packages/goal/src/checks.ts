import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CheckRunner } from "@nothankyouzzz/pi-contracts/checks";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { evaluateChecks, needsReview, workspace, type CheckRun, type Stamp, type Verdict } from "@nothankyouzzz/pi-workspace/extension";

type RecordOfRun = Readonly<{ id?: string; command: string; cwd: string; run: CheckRun }>;
const maxChecks = 8;
const label = (v: Verdict) => v === "stale" ? "earlier workspace · rerun required" : v;

function review(records: Iterable<RecordOfRun>, approving: boolean, current?: Stamp) {
	const evaluation = evaluateChecks(records, current);
	const pending = approving || evaluation.rows.some(row => row.verdict === "running" || row.verdict === "starting");
	return { rows: evaluation.rows, pending, passed: !pending && evaluation.passed };
}
export type GoalReview = ReturnType<typeof review>;

export function describeChecks({ rows, passed, pending }: GoalReview) {
	if (!rows.length && !pending) return "";
	const lines = [passed ? "All approved checks passed for this workspace." : "Checks not verified."];
	for (const row of rows) {
		const exit = row.exitCode === undefined ? "" : ` · exit ${row.exitCode ?? "none"}`;
		const stamp = row.run.state === "finished" ? row.run.before : undefined;
		const ref = stamp ? stamp.revision.slice(0, 10) + "/" + stamp.digest.slice(0, 12) : "not captured";
		lines.push(`${row.id ?? "—"} · ${label(row.verdict)}${exit} · ${ref}`,
			"  " + plainLine(row.cwd) + " · " + plainLine(row.command));
	}
	return lines.join("\n");
}

/** Approval and replacement are Goal policy. The workspace engine owns verdicts. */
export class GoalChecks {
	private runs = new Map<string, RecordOfRun>();
	private lifetime = new AbortController();
	private approving = false;
	private revision = 0;

	get active() { return this.runs.size > 0 || this.approving; }
	get pending() { return this.approving || [...this.runs.values()].some(r => r.run.state === "running"); }

	clear() {
		this.lifetime.abort();
		this.runs.clear();
	}

	async start(ctx: ExtensionCommandContext, command: string, runner: CheckRunner,
		update: (view: GoalReview) => void, onStart: () => void) {
		if (this.pending) throw new Error("Wait for the active check to finish or stop it in /jobs.");
		if (this.runs.size >= maxChecks && !this.runs.has(command)) throw new Error("A goal can have at most 8 distinct checks.");
		const { signal } = this.lifetime;
		const cwd = ctx.cwd;
		let before: Stamp | undefined;
		let approved = false;
		this.approving = true;
		this.revision++;
		try {
			const job = await runner(ctx, command, async () => {
				signal.throwIfAborted();
				onStart();
				approved = true;
				this.runs.set(command, { command, cwd, run: { state: "starting" } });
				// Unlike standalone checks, no command starts without a baseline.
				before = await workspace(cwd, signal);
				signal.throwIfAborted();
			});
			if (!job || !approved || signal.aborted) return;
			const { id } = job;
			this.runs.set(command, { id, command, cwd, run: { state: "running" } });
			update(review(this.runs.values(), true, before));
			void job.finished.catch(() => undefined).then(async exit => {
				if (signal.aborted) return;
				const after = await this.capture(ctx);
				if (signal.aborted) return;
				this.revision++;
				this.runs.set(command, { id, command, cwd, run: exit
					? { state: "finished", before, after, exit }
					: { state: "unavailable" } });
				update(review(this.runs.values(), false, after));
			});
		} finally {
			this.revision++;
			this.approving = false;
			if (!signal.aborted && approved && this.runs.get(command)?.run.state === "starting") {
				this.runs.set(command, { command, cwd, run: { state: "unavailable" } });
				update(review(this.runs.values(), false, before));
			}
		}
	}

	private async capture(ctx: ExtensionContext) {
		if (!ctx.isProjectTrusted()) return;
		const cwd = ctx.cwd;
		const stamp = await workspace(cwd, this.lifetime.signal).catch(() => undefined);
		return ctx.cwd === cwd && ctx.isProjectTrusted() ? stamp : undefined;
	}

	async inspect(ctx: ExtensionContext) {
		const revision = this.revision;
		const current = [...this.runs.values()].some(r => needsReview(r.run)) ? await this.capture(ctx) : undefined;
		// Do not publish or accept a stale review after replacement or shutdown.
		if (revision !== this.revision || this.lifetime.signal.aborted) return;
		return review(this.runs.values(), this.approving, current);
	}
}
