import { freshness, type Stamp } from "./fingerprint.ts";

/** Execution facts persist; reviews do not. In particular a command that
 * changed its own inputs must never pass, even if the old tree returns. */
export type CheckExit = Readonly<{
	status: "done" | "stopped" | "timed_out" | "failed";
	exitCode: number | null;
}>;
export type CheckRun = Readonly<{
	state: "pending" | "starting" | "running" | "unavailable";
}> | Readonly<{
	state: "finished";
	before?: Stamp;
	after?: Stamp;
	exit: CheckExit;
}>;

export function evaluateCheck(run: CheckRun, current?: Stamp) {
	if (run.state !== "finished") return run.state;
	const { before, after, exit } = run;
	if (exit.status !== "done") return exit.status;
	if (exit.exitCode !== 0) return "failed";
	const atExit = freshness(before, after);
	return atExit === "passed" ? freshness(after, current) : atExit;
}

export type Verdict = ReturnType<typeof evaluateCheck>;

export function needsReview(run: CheckRun) {
	return run.state === "finished" && evaluateCheck(run, run.after) === "passed";
}

export function evaluateChecks<T extends { run: CheckRun }>(records: Iterable<T>, current?: Stamp) {
	const rows = Array.from(records, record => ({
		...record, verdict: evaluateCheck(record.run, current),
		exitCode: record.run.state === "finished" ? record.run.exit.exitCode : undefined,
	} as const));
	const passedCount = rows.filter(r => r.verdict === "passed").length;
	return { rows, passedCount, passed: rows.length > 0 && passedCount === rows.length };
}
