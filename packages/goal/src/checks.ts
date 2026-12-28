import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CheckRunner } from "@nothankyouzzz/pi-contracts/checks";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { workspace, type Stamp } from "./workspace.ts";

export type Verdict = "starting" | "running" | "passed" | "failed" | "stopped" | "timed_out" | "stale" | "unavailable";

interface RecordOfRun {
	id?: string;
	command: string;
	cwd: string;
	stamp?: Stamp;
	exit?: number | null;
	verdict: Verdict;
}

const maxChecks = 8;
const label = (v: Verdict) => v === "stale" ? "earlier workspace · rerun required" : v;

/** One instance per goal. Re-running a command supersedes only that
 * command. A different passing command cannot hide an earlier failure. */
export class GoalChecks {
	private runs = new Map<string, RecordOfRun>();
	private lifetime = new AbortController();
	private approving = false;

	get active() { return this.runs.size > 0 || this.approving; }
	get passed() {
		return this.runs.size > 0 && !this.approving && [...this.runs.values()].every(r => r.verdict === "passed");
	}
	get pending() {
		return this.approving || [...this.runs.values()].some(r => r.verdict === "running");
	}

	clear() {
		this.lifetime.abort();
		this.runs.clear();
	}

	async start(ctx: ExtensionCommandContext, command: string, runner: CheckRunner,
		update: (id: string, verdict: Verdict) => void, onStart?: () => void) {
		if (this.pending) throw new Error("Wait for the active check to finish or stop it in /jobs.");
		if (this.runs.size >= maxChecks && !this.runs.has(command)) throw new Error("A goal can have at most 8 distinct checks.");
		const { signal } = this.lifetime;
		const record: RecordOfRun = { command, cwd: ctx.cwd, verdict: "starting" };
		this.approving = true;
		try {
			const run = await runner(ctx, command, async () => {
				signal.throwIfAborted();
				onStart?.();
				this.runs.set(command, record);
				record.stamp = await workspace(record.cwd, signal);
				signal.throwIfAborted();
			});
			if (!run || signal.aborted) return;
			record.id = run.id;
			record.verdict = "running";
			update(run.id, record.verdict);
			void run.finished.catch(() => undefined).then(async result => {
				if (signal.aborted) return;
				record.exit = result?.exitCode;
				let verdict: Verdict = "unavailable";
				if (result?.status === "done" && result.exitCode === 0) {
					const current = await this.capture(ctx);
					if (signal.aborted) return;
					this.invalidateOlder(ctx.cwd, current);
					verdict = !current || !record.stamp ? "unavailable" :
						record.stamp.digest === current.digest ? "passed" : "stale";
				} else if (result) verdict = result.status === "done" ? "failed" : result.status;
				if (signal.aborted) return;
				record.verdict = verdict;
				update(run.id, verdict);
			});
		} finally {
			this.approving = false;
			if (record.verdict === "starting" && this.runs.get(command) === record) {
				record.verdict = "unavailable";
				update("not started", record.verdict);
			}
		}
	}

	private async capture(ctx: ExtensionContext) {
		try {
			if (ctx.isProjectTrusted()) return await workspace(ctx.cwd, this.lifetime.signal);
		} catch { /* Missing input is never evidence of success. */ }
		return undefined;
	}

	async refresh(ctx: ExtensionContext) {
		if (![...this.runs.values()].some(r => r.verdict === "passed")) return;
		return this.invalidateOlder(ctx.cwd, await this.capture(ctx));
	}

	private invalidateOlder(cwd: string, current?: Stamp) {
		let changed: { id: string; verdict: Verdict } | undefined;
		for (const run of this.runs.values()) {
			if (run.verdict !== "passed") continue;
			if (!current) run.verdict = "unavailable";
			else if (run.cwd !== cwd || run.stamp?.digest !== current.digest) run.verdict = "stale";
			if (run.verdict !== "passed" && run.id) changed = { id: run.id, verdict: run.verdict };
		}
		return changed;
	}

	describe() {
		if (!this.active) return "";
		const lines = [this.passed ? "All approved checks passed for this workspace." : "Checks not verified."];
		for (const run of this.runs.values()) {
			const exit = run.exit === undefined ? "" : ` · exit ${run.exit ?? "none"}`;
			const ref = run.stamp ? run.stamp.revision.slice(0, 10) + "/" + run.stamp.digest.slice(0, 12) : "not captured";
			lines.push(`${run.id ?? "—"} · ${label(run.verdict)}${exit} · ${ref}`,
				"  " + plainLine(run.cwd) + " · " + plainLine(run.command));
		}
		return lines.join("\n");
	}
}
