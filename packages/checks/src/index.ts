import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { artifactState, canShowJobOutput, offerWork, redactedLine, sessionGuard, toolResult } from "@nothankyouzzz/pi-kit/extension";
import { evaluateChecks, needsReview, workspace, type CheckRun, type Stamp } from "@nothankyouzzz/pi-workspace/extension";
import { Type, type Static } from "typebox";

const check = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 80, pattern: "^[^\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]+$" }),
	command: Type.String({ minLength: 1, maxLength: 4096 }),
	timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800 })),
}, { additionalProperties: false });
const parameters = Type.Object({ checks: Type.Optional(Type.Array(check, { minItems: 1, maxItems: 8 })) }, { additionalProperties: false });

type Check = Static<typeof check>;
type Row = Readonly<{
	name: string;
	run: CheckRun;
	job?: string;
	artifact?: string;
	diagnostic?: string;
	reason?: string;
}>;

function validateBatch(ctx: ExtensionToolContext, checks: Check[]) {
	if (ctx.mode !== "tui" || !ctx.hasUI || !["read", "job_start", "job_status"].every(n => ctx.tools.some(t => t.name === n))) {
		throw new Error("Enable read, pi-jobs and both job tools in a trusted interactive session.");
	}
	const seen = new Set<string>();
	return checks.map(check => {
		const name = check.name.trim();
		if (!name || /\p{Bidi_Control}/u.test(name) || seen.has(name)) {
			throw new Error("Check names must be distinct, nonblank plain text.");
		}
		seen.add(name);
		return { ...check, name };
	});
}

async function run(ctx: ExtensionToolContext, name: "job_start" | "job_status", input: object, signal: AbortSignal) {
	// Never execute a shell directly. The real selected tools, their validation,
	// the permission hook and the usual cancellation path must all participate.
	const call = await ctx.executeTool(name, input, { signal });
	signal.throwIfAborted();
	const data = call.result.structuredContent;
	if (call.isError || !data || typeof data !== "object" || !("status" in data)) return;
	return data;
}

function report(pi: ExtensionAPI, ctx: ExtensionContext, batch: readonly Row[], current?: Stamp) {
	const { rows, passed, passedCount } = evaluateChecks(batch, current);
	const readable = batch.some(r => r.diagnostic || r.artifact) && canShowJobOutput(pi, ctx);
	const checks = rows.map(({ run: _run, artifact, diagnostic, exitCode, ...row }) => {
		const state = artifact && readable ? artifactState(pi, artifact, "job_status") : undefined;
		return {
			...row, ...(exitCode !== undefined && { exitCode }),
			...(state === "available" && artifact && { artifact }),
			...(state && state !== "available" && { artifactState: state }),
			...(readable && diagnostic && { diagnostic }),
		};
	});
	const lines = checks.map(c => [
		c.name, c.verdict, c.job, c.exitCode != null && `exit ${c.exitCode}`,
		c.artifact && `artifact ${c.artifact}`, c.artifactState && `artifact ${c.artifactState}`,
		c.reason, c.diagnostic && `output: ${c.diagnostic}`,
	].filter(Boolean).join(" · "));
	const text = checks.length ? [`Verification · ${passedCount}/${checks.length} passed`, ...lines].join("\n") : "No verification batch yet.";
	return toolResult(text, { checks, passed }, undefined);
}

export default function checks(pi: ExtensionAPI) {
	if (isWorker()) return;
	let latest: Row[] = [];
	let running = false;
	const capture = sessionGuard(pi, () => { latest = []; running = false; });
	offerWork(pi, "checks", () => running);

	function scope(ctx: ExtensionContext, signal?: AbortSignal) {
		const owner = capture(ctx);
		if (!owner) throw new Error("No current workspace.");
		const abort = signal ? AbortSignal.any([signal, owner.ioSignal]) : owner.ioSignal;
		function guard() {
			abort.throwIfAborted();
			if (!owner?.current() || !ctx.isProjectTrusted()) throw new Error("Verification requires a current, trusted project.");
		}
		async function stamp() {
			guard();
			const current = await workspace(ctx.cwd, abort).catch(() => undefined);
			guard();
			return current;
		}
		return { abort, stamp, guard };
	}

	async function runCheck(ctx: ExtensionToolContext, life: ReturnType<typeof scope>, check: Check,
		before: Stamp | undefined, started: (job: string) => void): Promise<Row> {
		const { name, ...input } = check;
		const start = await run(ctx, "job_start", input, life.abort);
		life.guard();
		if (!start || typeof start.id !== "string") {
			return { name, run: { state: "unavailable" }, reason: "job_start declined or unavailable" };
		}
		const job = start.id;
		started(job);
		const result = await run(ctx, "job_status", { id: job, wait: true, lines: 5 }, life.abort);
		life.guard();
		const status = result?.status;
		if (!result || result.id !== job ||
			(status !== "done" && status !== "failed" && status !== "timed_out" && status !== "stopped")) {
			return { name, job, run: { state: "unavailable" }, reason: "job_status unavailable; inspect /jobs" };
		}
		const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
		const ref = result.artifact;
		const artifact = ref && typeof ref === "object" && "id" in ref && typeof ref.id === "string" ? ref.id : undefined;
		const diagnostic = (status !== "done" || exitCode !== 0) && typeof result.output === "string"
			? redactedLine(result.output).slice(-600) : undefined;
		const after = await life.stamp();
		return { name, job, artifact, diagnostic, run: { state: "finished", exit: { status, exitCode }, before, after } };
	}

	async function inspect(ctx: ExtensionContext, signal?: AbortSignal) {
		const batch = latest;
		const { stamp, guard } = scope(ctx, signal);
		guard();
		const snapshot = batch.slice();
		const current = snapshot.some(row => needsReview(row.run)) ? await stamp() : undefined;
		if (latest !== batch) throw new Error("Verification batch changed. Check again.");
		return report(pi, ctx, snapshot, current);
	}

	pi.registerCommand("checks", {
		description: "Review the latest verification batch and recheck workspace freshness",
		async handler(_, ctx) {
			const text = (await inspect(ctx)).content[0].text;
			if (ctx.hasUI) ctx.ui.notify(text, "info");
			else if (ctx.mode === "print") process.stdout.write(text + "\n");
			else process.stderr.write(text + "\n");
		},
	});
	pi.registerTool({
		name: "verify", label: "Verify workspace", parameters, executionMode: "sequential",
		description: "Run up to 8 distinct named checks sequentially via job_start/job_status (trusted TUI). Each batch replaces the last. Omit checks to inspect freshness. Requires a committed Git workspace for a passing verdict. Does not satisfy /goal approvals.",
		promptSnippet: "Run independent named checks or verify that their results are still current",
		reachesTools: () => ["job_start", "job_status"],
		outputSchema: Type.Object({ passed: Type.Boolean(), checks: Type.Array(Type.Object({ name: Type.String(), verdict: Type.String(),
			job: Type.Optional(Type.String()), exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])), artifact: Type.Optional(Type.String()),
			artifactState: Type.Optional(Type.String()), diagnostic: Type.Optional(Type.String()), reason: Type.Optional(Type.String()) })) }),
		async execute(_, { checks }, signal, _update, ctx) {
			if (!checks) return inspect(ctx, signal);
			if (running) throw new Error("A verification batch is already running.");
			const inputs = validateBatch(ctx, checks);
			const batch: Row[] = inputs.map(({ name }) => ({ name, run: { state: "pending" } }));
			const life = scope(ctx, signal);
			life.guard();
			running = true;
			latest = batch;
			let current: Stamp | undefined;
			try {
				current = await life.stamp();
				for (const [i, input] of inputs.entries()) {
					const { name } = input;
					batch[i] = { name, run: { state: "starting" } };
					const row = await runCheck(ctx, life, input, current, job => {
						batch[i] = { name, job, run: { state: "running" } };
					});
					life.guard();
					batch[i] = row;
					// A finished check (even a failed test) gives the next baseline.
					// A declined or interrupted launch ends this batch instead.
					if (row.run.state !== "finished") {
						current = undefined;
						break;
					}
					current = row.run.after;
				}
			} finally {
				if (batch === latest) running = false;
				for (const [i, row] of batch.entries()) {
					if (row.run.state !== "finished") batch[i] = { ...row, run: { state: "unavailable" } };
				}
			}
			// Use the last end stamp for the whole batch. Interrupted launches
			// have no end stamp; recheck earlier passes before reporting them.
			return current ? report(pi, ctx, batch, current) : inspect(ctx, signal);
		},
	});
}
