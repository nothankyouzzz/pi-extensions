import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkRunner } from "@nothankyouzzz/pi-contracts/checks";
import { GoalChecks, describeChecks, type GoalReview } from "./checks.ts";
import { branchScope, scriptGroup, toolResult, offerWork, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { offerActivityPanel, publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { Type, type Static } from "typebox";
import {
	MAX_EVIDENCE_PER_REPORT, applyReport, activityEvent, createGoal, decideAuto, guidance,
	onGoalInput, parseGoalArgs, statusLabel, statusText, type GoalReport, type GoalState,
} from "./model.ts";

function StringEnum<const T extends readonly string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values] });
}
const reportParameters = Type.Object({
	outcome: StringEnum(["progress", "done", "blocked", "needs_confirmation"]),
	evidence: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
		maxItems: MAX_EVIDENCE_PER_REPORT, description: "Concrete observed evidence, checks run and their results." })),
	verification: Type.Optional(Type.String({ minLength: 1, maxLength: 1000,
		description: "Required for done: the human verification step the user still needs to perform." })),
	reason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: "Required for blocked or needs_confirmation." })),
}, { additionalProperties: false });
type ReportParams = Static<typeof reportParameters>;

function say(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

export default function goal(pi: ExtensionAPI) {
	// Workers get no goal tool, command, activity or UI state.
	if (isWorker()) return;

	let state: GoalState | undefined;
	let checks = new GoalChecks();
	let epoch = 0;
	let unsubscribeAuto: (() => void) | undefined;
	let activityShown = false, activitySignature: string | undefined, lastStatus: string | undefined;
	const currentSession = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

	function syncActivity(next: GoalState | undefined) {
		if (!next) {
			if (!activityShown) return;
			publishActivity(pi, { source: "goal", id: "current", label: "Goal", state: "removed" });
			activityShown = false; activitySignature = undefined;
			return;
		}
		const event = activityEvent(next);
		const signature = `${event.state}\0${event.label}\0${event.detail ?? ""}`;
		if (activityShown && signature === activitySignature) return;
		publishActivity(pi, event);
		activityShown = true;
		activitySignature = signature;
	}
	function syncStatus(ctx: ExtensionContext, next: GoalState | undefined) {
		if (!ctx.hasUI) return;
		const label = statusLabel(next);
		if (label === lastStatus) return;
		statusline.publish(ctx, "goal", label);
		lastStatus = label;
	}
	function setState(ctx: ExtensionContext, next: GoalState | undefined) {
		epoch++;
		if (!next) {
			if (checks.active) publishActivity(pi, { source: "goal", id: "checks", state: "removed", label: "Goal checks" });
			checks.clear();
			checks = new GoalChecks();
		}
		state = next;
		// Pi rebuilds a branch projection for each registered boundary handler.
		if (next?.auto) unsubscribeAuto ??= pi.on("agent_before_settle", beforeSettle);
		else { unsubscribeAuto?.(); unsubscribeAuto = undefined; }
		syncStatus(ctx, next);
		syncActivity(next);
	}
	function stopAuto(ctx: ExtensionContext, reason: string) {
		if (state?.auto) setState(ctx, { ...state, auto: false, autoOff: reason });
	}

	function publishChecks(view: GoalReview) {
		const progress = view.pending ? "running" : view.passed ? "done" : "waiting";
		const row = view.rows.find(r => r.verdict === "running") ?? view.rows.find(r => r.verdict !== "passed") ?? view.rows.at(-1);
		if (!row) return;
		const detail = row.verdict === "stale" ? "Earlier workspace · rerun required" : row.verdict;
		publishActivity(pi, { source: "goal", id: "checks", label: "Goal checks · " + (row.id ?? "not started"), state: progress, detail });
	}

	// A stale checkout changes what the user sees, not the original done report.
	function effectiveGoal(goal: GoalState, view: GoalReview): GoalState {
		if (goal.phase !== "done" || view.passed || !view.rows.length) return goal;
		return { ...goal, phase: "running", verification: undefined, reason: "Recheck the current workspace." };
	}

	async function show(ctx: ExtensionContext) {
		const goal = state;
		if (!goal) return say(ctx, statusText(undefined));
		const view = await checks.inspect(ctx);
		if (!view || goal !== state) return;
		const visible = effectiveGoal(goal, view);
		syncStatus(ctx, visible);
		syncActivity(visible);
		publishChecks(view);
		const report = describeChecks(view) || (visible.phase === "done" ? "Reported only · no automated checks." : "");
		say(ctx, [statusText(visible), report].filter(Boolean).join("\n"));
	}

	offerWork(pi, "goal", () => checks.pending);
	offerActivityPanel(pi, "goal", show);
	pi.registerCommand("goal", {
		description: "Track a goal · /goal [--continue] <condition> · /goal check <command> · /goal [status|clear]",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			if (value && !value.startsWith("--")) return null;
			const choices = value.startsWith("--c") ? ["--continue"] : ["status", "clear", "check", "--continue"];
			return choices.filter(item => item.startsWith(value)).map(value => ({ value, label: value }));
		},
		async handler(args, ctx) {
			if (state && state.sessionId !== currentSession(ctx)) setState(ctx, undefined);
			if (/^check(?:\s|$)/.test(args.trimStart())) {
				const command = args.trimStart().slice("check ".length);
				if (!command.trim()) return say(ctx, "Usage: /goal check <command>", "warning");
				if (!state) return say(ctx, "Set a goal first with /goal <condition>.", "warning");
				if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.isProjectTrusted()) {
					return say(ctx, "Checks require the interactive Pi TUI and a trusted project.", "warning");
				}
				const current = checks, goal = state;
				if (goal.phase === "done") {
					const view = await current.inspect(ctx);
					if (!view || state !== goal) return;
					if (effectiveGoal(goal, view).phase === "done") return say(ctx, "Set a new goal first.", "warning");
				}
				if (state.phase === "failed") return say(ctx, "Set a new goal first.", "warning");
				const runner = checkRunner(pi);
				if (!runner) return say(ctx, "Enable pi-jobs to run a goal check.", "warning");
				try {
					await current.start(ctx, command, runner, publishChecks, () => {
						if (current !== checks || !state || state.phase === "failed") throw new Error("Goal changed during approval.");
						if (state.phase === "done") setState(ctx, { ...state, phase: "running", verification: undefined });
						stopAuto(ctx, "checking workspace");
					});
				} catch (error) {
					if (current === checks) say(ctx, plainLine(error instanceof Error ? error.message : "Could not start check."), "warning");
				}
				return;
			}
			const parsed = parseGoalArgs(args);
			if (parsed.kind === "error") return say(ctx, parsed.message, "warning");
			if (parsed.kind === "show") return show(ctx);
			if (parsed.kind === "clear") {
				if (!state) return say(ctx, "No active goal.");
				setState(ctx, undefined);
				return say(ctx, "Goal cleared.");
			}
			if (parsed.auto) {
				if (!ctx.hasUI) {
					return say(ctx, "Auto-follow-up needs user confirmation and was not started. Use /goal <condition> for manual tracking.", "warning");
				}
				const token = epoch;
				const sessionId = currentSession(ctx);
				const signal = ctx.signal;
				let confirmed = false;
				try {
					confirmed = await ctx.ui.confirm("Enable goal auto-follow-up?",
						"Pi may start up to 2 automatic follow-up turns for this goal. Turns can be billable. It stops on user input, abort, error, no progress, the 2-turn limit or session change.",
						{ blockedKind: "question", ...(signal ? { signal } : {}) });
				} catch (error) {
					if (signal?.aborted) return say(ctx, "Goal not started; auto-follow-up was not confirmed.");
					throw error;
				}
				if (!confirmed || signal?.aborted) return say(ctx, "Goal not started; auto-follow-up was not confirmed.");
				if (token !== epoch || currentSession(ctx) !== sessionId) {
					return say(ctx, "Goal not started: the session changed while waiting for confirmation.", "warning");
				}
			}
			if (state) setState(ctx, undefined);
			setState(ctx, createGoal(parsed.condition, currentSession(ctx), parsed.auto));
			return say(ctx, parsed.auto ? "Goal set with confirmed auto-follow-up (max 2 turns)."
				: "Goal set for manual tracking; the next prompt receives silent guidance.");
		},
	});

	pi.registerTool({
		name: "goal_report",
		label: "Report goal",
		description: "Report progress, completion, a blocker or a need for user confirmation on the active user goal. done requires current approved checks (if any), concrete evidence and a human verification step; blocked and needs_confirmation require a reason.",
		promptSnippet: "Report goal progress, evidence, completion or blockers",
		parameters: reportParameters,
		...scriptGroup(pi, ["goal_report"], "Report progress on a user-defined goal."),
		outputSchema: Type.Object({ outcome: Type.String(), phase: Type.String(), evidence: Type.Integer(), auto: Type.Boolean(), checksPassed: Type.Boolean() }),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (isWorker()) throw new Error("Goal reporting is not available to workers.");
			if (signal?.aborted) throw new Error("Goal report cancelled.");
			if (!state || state.sessionId !== currentSession(ctx)) {
				throw new Error("No active goal in this session. Use /goal <condition> to set one.");
			}
			const input = params as unknown as ReportParams;
			let checksPassed = false;
			if (input.outcome === "done" && checks.active) {
				const goal = state;
				const view = await checks.inspect(ctx);
				signal?.throwIfAborted();
				if (state !== goal || !view?.passed || checks.pending) throw new Error("Required checks are not current. Review /goal status and rerun them before reporting done.");
				checksPassed = true;
			}
			const result = applyReport(state, input as GoalReport);
			setState(ctx, result.state);
			const data = { outcome: input.outcome, phase: result.state.phase, evidence: result.state.evidence.length,
				auto: result.state.auto, checksPassed };
			return toolResult(result.summary, data, data);
		},
	});

	branchScope(pi, ctx => setState(ctx, undefined));
	pi.on("input", (_event, ctx) => {
		if (state && state.sessionId !== currentSession(ctx)) setState(ctx, undefined);
		else if (state?.auto) setState(ctx, onGoalInput(state));
		return { action: "continue" as const };
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!state) return;
		if (state.sessionId !== currentSession(ctx)) return setState(ctx, undefined);
		if (state.phase !== "running" && state.phase !== "waiting") return;
		event.systemPromptOptions.sections.goal = guidance(state) + (checks.active ?
			"\nThis goal has required local checks. A human must approve a fresh run if a check fails or the workspace changes." : "");
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!state?.auto) return;
		if (event.aborted) {
			stopAuto(ctx, "run aborted");
			say(ctx, "Goal auto-follow-up stopped: run aborted.", "warning");
		} else if (!state.pendingStart) stopAuto(ctx, "run settled");
	});
	function beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | void {
		if (!state) return;
		const sessionId = currentSession(ctx);
		if (state.sessionId !== sessionId) return setState(ctx, undefined);
		if (!state.auto) return;
		if (ctx.signal?.aborted) return stopAuto(ctx, "run aborted");
		const decision = decideAuto(state, event.outcome, sessionId);
		setState(ctx, decision.state);
		if (decision.action === "stop") { if (decision.notify) say(ctx, decision.notify, "warning"); return; }
		return { continue: true, entries: [...event.entries,
			{ type: "custom_message" as const, customType: "goal-followup", content: decision.prompt, display: false }] };
	}
}
