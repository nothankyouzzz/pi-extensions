import type { Activity } from "@nothankyouzzz/pi-contracts/activity";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
export const MAX_FOLLOWUPS = 2;
export const MAX_EVIDENCE_PER_REPORT = 8;
export const MAX_STORED_EVIDENCE = 20;
export const CONDITION_LIMIT = 500;
const ITEM_LIMIT = 500;
const TEXT_LIMIT = 1000;
export const OUTCOMES = ["progress", "done", "blocked", "needs_confirmation"] as const;
export type ReportOutcome = (typeof OUTCOMES)[number];
export type GoalPhase = "running" | "waiting" | "done" | "failed";
export type AutoOutcome = "completed" | "aborted" | "error";
export interface GoalState {
	condition: string; phase: GoalPhase; evidence: string[]; verification?: string; reason?: string;
	/** Only an explicitly confirmed /goal --continue starts with this true. */
	auto: boolean; pendingStart: boolean; followups: number; maxFollowups: number;
	/** Increases only on a meaningful report: new evidence, phase or verification. */
	revision: number;
	/** revision last seen when an automatic follow-up was requested. */
	marker: number; sessionId: string; autoOff?: string;
}
export interface GoalReport { outcome?: unknown; evidence?: unknown; verification?: unknown; reason?: unknown; }
export interface ReportResult { state: GoalState; summary: string; }
export type GoalCommand = { kind: "show" } | { kind: "clear" } | { kind: "set"; condition: string; auto: boolean } | { kind: "error"; message: string };
export type AutoDecision = { action: "continue"; state: GoalState; prompt: string } | { action: "stop"; state: GoalState; reason?: string; notify?: string };
function text(value: unknown, label: string, limit: number, required: boolean): string | undefined {
	if (typeof value !== "string") {
		if (required) throw new Error(`${label} must be a string.`);
		return undefined;
	}
	const cleaned = plainLine(value);
	if (!cleaned) {
		if (required) throw new Error(`${label} must not be blank.`);
		return undefined;
	}
	if (cleaned.length > limit) throw new Error(`${label} must be at most ${limit} characters.`);
	return cleaned;
}
function cleanEvidence(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error("evidence must be an array of strings.");
	if (value.length > MAX_EVIDENCE_PER_REPORT) throw new Error(`evidence must contain at most ${MAX_EVIDENCE_PER_REPORT} items.`);
	const items: string[] = [];
	for (const raw of value) {
		const item = text(raw, "evidence item", ITEM_LIMIT, true)!;
		if (!items.includes(item)) items.push(item);
	}
	return items;
}
export function createGoal(condition: string, sessionId: string, auto: boolean): GoalState {
	return {
		condition: text(condition, "Goal condition", CONDITION_LIMIT, true)!,
		phase: "running", evidence: [], auto, pendingStart: auto, followups: 0, maxFollowups: MAX_FOLLOWUPS,
		revision: 0, marker: 0, sessionId,
	};
}
export function parseGoalArgs(args: string): GoalCommand {
	const trimmed = args.trim();
	if (!trimmed || trimmed === "status") return { kind: "show" };
	if (trimmed === "clear") return { kind: "clear" };
	let auto = false, rest = trimmed;
	const prefix = /^--continue(?:\s+|$)/.exec(rest);
	if (prefix) {
		auto = true;
		rest = rest.slice(prefix[0].length).trim();
	}
	if (!rest) return { kind: "error", message: "Usage: /goal [--continue] <condition>" };
	if (rest.startsWith("--")) return { kind: "error", message: "Usage: /goal [--continue] <condition> | /goal [status|clear]" };
	try {
		return { kind: "set", condition: text(rest, "Goal condition", CONDITION_LIMIT, true)!, auto };
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : "Invalid goal condition." };
	}
}

export function applyReport(state: GoalState, report: GoalReport): ReportResult {
	if (state.phase === "done" || state.phase === "failed") {
		throw new Error("Goal is already closed. Use /goal status or /goal clear.");
	}
	const outcome = report.outcome;
	if (typeof outcome !== "string" || !(OUTCOMES as readonly string[]).includes(outcome)) {
		throw new Error(`outcome must be one of: ${OUTCOMES.join(", ")}.`);
	}
	const evidence = cleanEvidence(report.evidence);
	const verification = text(report.verification, "verification", TEXT_LIMIT, false);
	const reason = text(report.reason, "reason", TEXT_LIMIT, false);
	const merged = [...state.evidence];
	const fresh: string[] = [];
	for (const item of evidence) {
		if (merged.includes(item)) continue;
		if (merged.length >= MAX_STORED_EVIDENCE) throw new Error(`Stored evidence is limited to ${MAX_STORED_EVIDENCE} items.`);
		merged.push(item);
		fresh.push(item);
	}
	const base: GoalState = { ...state, evidence: merged, revision: state.revision + 1, reason: undefined };
	const stopAuto = (autoOff: string) => state.auto ? { auto: false, autoOff } : {};
	switch (outcome as ReportOutcome) {
		case "progress":
			if (!fresh.length) throw new Error("Progress report must add at least one new evidence item.");
			return { state: { ...base, phase: "running" }, summary: `Recorded ${fresh.length} new evidence item(s).` };
		case "done":
			if (!evidence.length) throw new Error("Done report requires at least one evidence item.");
			if (!verification) throw new Error("Done report requires a human verification step.");
			return { state: { ...base, phase: "done", verification, ...stopAuto("goal reported done") },
				summary: `Goal reported done with ${evidence.length} evidence item(s). Human verification: ${verification}` };
		case "blocked":
			if (!reason) throw new Error("Blocked report requires a reason.");
			return { state: { ...base, phase: "failed", reason, ...stopAuto("goal reported blocked") },
				summary: `Goal reported blocked: ${reason}` };
		case "needs_confirmation":
			if (!reason) throw new Error("needs_confirmation report requires a reason.");
			return { state: { ...base, phase: "waiting", reason, ...stopAuto("awaiting user confirmation") },
				summary: `Goal is waiting for user confirmation: ${reason}` };
	}
	throw new Error("Unsupported goal report outcome.");
}

/** The first input after explicit approval starts the goal; later input stops auto mode. */
export function onGoalInput(state: GoalState): GoalState {
	if (!state.auto) return state;
	if (state.pendingStart) return { ...state, pendingStart: false };
	return { ...state, auto: false, autoOff: "user input" };
}

export function followupPrompt(condition: string) {
	return [
		`Continue the active user goal: ${JSON.stringify(condition)}`,
		"Use goal_report to record concrete new evidence as you make progress. If complete, report done with evidence and a human verification step. If blocked or user confirmation is needed, report blocked or needs_confirmation and stop.",
		"Do not request or assume new permissions, push or publish, or delegate automatically. Stop when the user must confirm.",
	].join("\n");
}

/** Exactly one boundary decision: no timers, no model calls, at most MAX_FOLLOWUPS continuations. */
export function decideAuto(state: GoalState, outcome: AutoOutcome, sessionId: string): AutoDecision {
	if (!state.auto) return { action: "stop", state };
	const stop = (reason: string, notify?: string): AutoDecision => ({
		action: "stop", state: { ...state, auto: false, autoOff: reason }, reason, ...(notify ? { notify } : {}) });
	if (state.sessionId !== sessionId) return stop("session changed", "Goal auto-follow-up stopped: session changed.");
	if (outcome === "aborted") return stop("run aborted", "Goal auto-follow-up stopped: run aborted.");
	if (outcome === "error") return stop("run failed", "Goal auto-follow-up stopped: run failed.");
	// Never send an automatic turn before the first user prompt starts the goal.
	if (state.pendingStart) return { action: "stop", state };
	if (state.phase === "waiting") return stop("awaiting user confirmation");
	if (state.phase !== "running") return stop(state.phase === "done" ? "goal done" : "goal blocked");
	if (state.followups >= state.maxFollowups) return stop("follow-up limit reached", "Goal auto-follow-up stopped: limit of 2 reached.");
	if (state.followups > 0 && state.revision <= state.marker) {
		return stop("no progress since last follow-up", "Goal auto-follow-up stopped: no new progress.");
	}
	const followups = state.followups + 1;
	return { action: "continue", prompt: followupPrompt(state.condition),
		state: { ...state, followups, marker: state.revision,
			...(followups >= state.maxFollowups ? { auto: false, autoOff: "follow-up limit reached" } : {}) } };
}

export function guidance(state: GoalState) {
	const lines = [`Active user goal: ${JSON.stringify(state.condition)}`];
	if (state.phase === "waiting" && state.reason) lines.push(`Awaiting user confirmation: ${state.reason}`);
	if (state.phase === "running") lines.push("Record concrete evidence with goal_report. Report done only with evidence and a human verification step; report blocked or needs_confirmation and stop.");
	lines.push("Do not request or assume new permissions, push or publish, or delegate automatically. Stop when user confirmation is needed.");
	return lines.join("\n");
}

export function statusLabel(state: GoalState | undefined): string | undefined {
	if (!state) return undefined;
	if (state.phase === "running") return state.auto ? `goal ${state.followups}/${state.maxFollowups}` : "goal";
	return state.phase === "waiting" ? "goal wait" : state.phase === "done" ? "goal done" : "goal blocked";
}

export function activityEvent(state: GoalState): Activity {
	const base = { source: "goal", id: "current" };
	if (state.phase === "running") {
		const detail = state.auto ? `auto follow-up ${state.followups}/${state.maxFollowups}`
			: state.autoOff ? `auto stopped: ${state.autoOff}` : "manual guidance";
		return { ...base, label: "Goal in progress", state: "running", detail };
	}
	if (state.phase === "waiting") return { ...base, label: "Goal needs confirmation", state: "waiting", detail: "awaiting user" };
	if (state.phase === "done") return { ...base, label: "Goal done", state: "done", detail: "human verification requested" };
	return { ...base, label: "Goal blocked", state: "failed", detail: "reported blocked" };
}

export function statusText(state: GoalState | undefined): string {
	if (!state) return "No active goal. Use /goal <condition> or /goal --continue <condition>.";
	const followUp = state.auto ? `auto (${state.followups}/${state.maxFollowups})`
		: state.autoOff ? `stopped (${state.autoOff})` : "manual";
	const lines = [`Goal: ${state.condition}`, `State: ${state.phase} · follow-up: ${followUp}`];
	if (state.evidence.length) lines.push(`Evidence (${state.evidence.length}):`, ...state.evidence.map(item => `  - ${item}`));
	else lines.push("Evidence: none");
	if (state.verification) lines.push(`Human verification: ${state.verification}`);
	if (state.reason) lines.push(`Reason: ${state.reason}`);
	return lines.join("\n");
}
