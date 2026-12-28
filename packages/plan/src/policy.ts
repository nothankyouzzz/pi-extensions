/** Model-facing tools allowed while plan mode is active. */
export const PLAN_TOOLS = [
	"read", "ls", "find", "grep",
	"ask_question",
	"context_search", "context_read", "context_stats", "context_usage",
	"task_list", "task_get",
	"change_summary",
	"present_plan",
] as const;

export const ALLOWED_TOOLS: ReadonlySet<string> = new Set(PLAN_TOOLS);

export const PLAN_GUIDELINE =
	"Plan mode is active (read-only): inspect with read-only tools, do not modify files or run commands, and submit the plan with present_plan for explicit user approval. Only approval or /plan off exits plan mode.";

/** Keep the currently active read-only tools and add present_plan for this run only. */
export function filterTools(selected: readonly string[]): string[] {
	const next = selected.filter(name => ALLOWED_TOOLS.has(name));
	if (!next.includes("present_plan")) next.push("present_plan");
	return next;
}

export function blockedReason(name: string): string {
	const safe = name.replace(/[\x00-\x1f\x7f-\x9f]/g, "?").slice(0, 80) || "tool";
	return `Plan mode is read-only: "${safe}" is blocked. Allowed tools: ${PLAN_TOOLS.join(", ")}. Submit a plan with present_plan, or ask the user to run /plan off.`;
}
