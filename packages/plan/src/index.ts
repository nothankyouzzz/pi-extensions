import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { Type, type Static } from "typebox";
import { ALLOWED_TOOLS, blockedReason, filterTools, PLAN_GUIDELINE } from "./policy.ts";
import { reviewPlan } from "./review.ts";

export type { Decision } from "./review.ts";

export const parameters = Type.Object({
	plan: Type.String({
		description: "Concise proposed plan for the user to review. Include the goal, steps, files and verification.",
	}),
});

export type PresentPlanInput = Static<typeof parameters>;

type Status = "approved" | "revise" | "cancelled" | "invalid" | "unavailable" | "stale";

function result(text: string, status: Status, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: { status },
		...(isError ? { isError: true } : {}),
	};
}

function toolText(text: string, expanded = false) {
	const component = expanded ? new Text(text, 0, 0) : new TruncatedText(text, 0, 0);
	return {
		invalidate: () => component.invalidate(),
		render: (width: number) => width >= 2 ? component.render(width) : width === 1 ? ["…"] : [],
	};
}

export default function plan(pi: ExtensionAPI) {
	if (isWorker()) return;
	let active = false;
	let previous: string[] | undefined;
	let epoch = 0;
	const reviews = new Set<AbortController>();

	function activity(state: "running" | "waiting" | "done" | "removed", label: string, detail?: string) {
		publishActivity(pi, { source: "plan", id: "current", state, label, ...(detail ? { detail } : {}) });
	}

	function indicator(ctx: ExtensionContext, on: boolean) {
		statusline.publish(ctx, "plan", on ? "plan" : undefined);
	}

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" = "info") {
		if (ctx.hasUI) ctx.ui.notify(text, level);
	}

	function abortReviews() {
		for (const review of reviews) review.abort();
		reviews.clear();
	}

	function enter(ctx: ExtensionContext) {
		if (active) return;
		active = true;
		epoch++;
		abortReviews();
		indicator(ctx, true);
		activity("running", "Plan mode", "Read-only");
	}

	function leave(ctx: ExtensionContext, outcome: "approved" | "off" | "reset" | "shutdown") {
		if (!active) return;
		active = false;
		epoch++;
		abortReviews();
		indicator(ctx, false);
		if (outcome === "approved") activity("done", "Plan approved");
		else activity("removed", "Plan mode");
	}

	// Pi applies selectedTools to the live agent as well as the prompt.
	// Restore the actual prior loadout only once the whole run has settled;
	// an approval must not unlock writes in the middle of a tool batch.
	function restoreTools() {
		if (!previous) return;
		const baseline = previous;
		previous = undefined;
		const current = pi.getActiveTools();
		if (current.every(name => ALLOWED_TOOLS.has(name)) &&
			(current.length !== baseline.length || current.some(name => !baseline.includes(name)))) {
			pi.setActiveTools(baseline);
		}
	}

	function reviewState(state: "waiting" | "running") {
		if (!active) return;
		if (state === "waiting") activity("waiting", "Plan review", "Approve, revise or cancel");
		else activity("running", "Plan mode", "Read-only");
	}

	function prefill(ctx: ExtensionContext, task: string) {
		if (!ctx.hasUI) return;
		const draft = ctx.ui.getEditorText();
		ctx.ui.setEditorText(draft.trim() ? draft + "\n\n" + task : task);
	}

	pi.registerTool({
		name: "present_plan",
		label: "Present plan",
		description: "Submit a concise proposed plan to the user for explicit review. In plan mode the user chooses Approve, Revise or Cancel. Only Approve ends read-only plan mode; Revise and Cancel keep it on. Do not call outside plan mode.",
		promptSnippet: "Submit your read-only plan for explicit user approval",
		promptGuidelines: ["present_plan requires explicit user approval; only Approve exits plan mode, while Revise and Cancel keep it read-only."],
		parameters,
		defaultActive: false,
		async execute(_id, input: PresentPlanInput, signal, _update, ctx) {
			if (!active) return result("Plan mode is not active. Use /plan on before presenting a plan.", "invalid", true);
			if (!input.plan.trim()) return result("Plan cannot be empty. Describe the proposed steps, files and verification.", "invalid", true);
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				return result("Plan approval requires the interactive Pi TUI. Plan mode is still on; run /plan off to exit read-only mode.", "unavailable", true);
			}
			const token = epoch;
			reviewState("waiting");
			const local = new AbortController();
			const parent = signal ?? ctx.signal;
			const forward = () => local.abort();
			if (parent?.aborted) local.abort();
			else parent?.addEventListener("abort", forward, { once: true });
			reviews.add(local);
			let decision: Awaited<ReturnType<typeof reviewPlan>>;
			try {
				decision = await reviewPlan(ctx.ui, input.plan, local.signal);
			} catch (error) {
				if (token === epoch && active) reviewState("running");
				throw error;
			} finally {
				parent?.removeEventListener("abort", forward);
				reviews.delete(local);
			}
			// A branch change, reset or /plan off invalidates this review. Even a late
			// Approve must never affect a later plan session or turn plan mode off.
			if (token !== epoch || !active) {
				return result("Plan review ended because plan mode or the session changed. No approval was applied.", "stale", true);
			}
			if (decision === "approve") {
				leave(ctx, "approved");
				return result("Plan approved. Plan mode is off; full tools return on the next user message. Summarize the approval and wait.", "approved");
			}
			reviewState("running");
			if (decision === "revise") {
				return result("Revisions requested. Plan mode is still on: update the plan and call present_plan again.", "revise");
			}
			return result("Plan review cancelled. Plan mode is still on; do not implement yet.", "cancelled");
		},
		renderCall(args, theme) {
			const first = typeof args?.plan === "string" ? args.plan.split("\n").find(line => line.trim()) ?? "" : "";
			return toolText(theme.fg("toolTitle", theme.bold("present_plan ")) + theme.fg("muted", plainLine(first)));
		},
		renderResult(response, { expanded }, theme) {
			const text = response.content[0]?.type === "text" ? response.content[0].text : "";
			if (expanded) return toolText(text.split("\n").map(plainLine).join("\n"), true);
			const status = (response.details as { status?: string } | undefined)?.status;
			const tone = status === "approved" ? "success" : response.isError ? "error" : "muted";
			return toolText(theme.fg(tone, plainLine(text)));
		},
	});

	pi.registerCommand("plan", {
		description: "Plan read-only before edits (/plan [on|off|<task>])",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			if (value === "on" || value === "off") return null;
			const matches = ["on", "off"].filter(choice => choice.startsWith(value));
			return matches.length ? matches.map(choice => ({ value: choice, label: choice })) : null;
		},
		async handler(args, ctx) {
			const raw = args.trim();
			if (!raw) {
				enter(ctx);
				return notify(ctx, "Plan mode on — read-only tools only. Use /plan off to exit.");
			}
			const lower = raw.toLowerCase();
			if (lower === "off") {
				if (!active) return notify(ctx, "Plan mode is already off.");
				leave(ctx, "off");
				return notify(ctx, "Plan mode off — full tools return on the next message.");
			}
			if (lower === "on") {
				if (active) return notify(ctx, "Plan mode is already on — read-only tools only.");
				enter(ctx);
				return notify(ctx, "Plan mode on — read-only tools only. Use /plan off to exit.");
			}
			enter(ctx);
			prefill(ctx, raw);
			notify(ctx, ctx.hasUI ? "Plan mode on — task placed in the editor. Submit when ready." : "Plan mode on — read-only tools only.");
		},
	});

	pi.on("before_agent_start", (event) => {
		if (!active) return;
		previous ??= [...pi.getActiveTools()];
		const options = event.systemPromptOptions;
		const tools = filterTools(options.selectedTools);
		options.selectedTools.splice(0, options.selectedTools.length, ...tools);
		if (!options.promptGuidelines.includes(PLAN_GUIDELINE)) options.promptGuidelines.push(PLAN_GUIDELINE);
	});
	pi.on("agent_settled", restoreTools);

	pi.on("tool_call", (event) => {
		if ((!active && !previous) || ALLOWED_TOOLS.has(event.toolName)) return;
		return { block: true, reason: blockedReason(event.toolName) };
	});

	pi.on("session_start", (_event, ctx) => {
		if (active) leave(ctx, "reset");
		else active = false;
	});
	pi.on("session_tree", (_event, ctx) => { restoreTools(); leave(ctx, "reset"); });
	pi.on("session_shutdown", (_event, ctx) => { restoreTools(); leave(ctx, "shutdown"); });
}
