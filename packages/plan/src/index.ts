import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { canEditDraft, onBranchChange, plainLine, toolText } from "@nothankyouzzz/pi-kit/extension";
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

export default function plan(pi: ExtensionAPI) {
	if (isWorker()) return;
	// Each activation owns its reviews. The tool restriction has a separate
	// lifetime: even after approval, it lasts until the run settles.
	let mode: AbortController | undefined;
	let previous: { tools: string[]; hidden: string[] } | undefined;

	function activity(state: "running" | "waiting" | "done" | "removed", label: string, detail?: string) {
		publishActivity(pi, { source: "plan", id: "current", state, label, ...(detail ? { detail } : {}) });
	}

	function indicator(ctx: ExtensionContext, on: boolean) {
		statusline.publish(ctx, "plan", on ? "plan" : undefined);
	}

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" = "info") {
		if (ctx.hasUI) ctx.ui.notify(text, level);
	}

	function enter(ctx: ExtensionContext) {
		if (mode) return;
		mode = new AbortController();
		indicator(ctx, true);
		activity("running", "Plan mode", "Read-only");
	}

	function leave(ctx: ExtensionContext, outcome: "approved" | "off" | "reset" | "shutdown") {
		if (!mode) return;
		const ended = mode;
		mode = undefined;
		ended.abort();
		indicator(ctx, false);
		if (outcome === "approved") activity("done", "Plan approved");
		else activity("removed", "Plan mode");
	}

	// Pi applies selectedTools to the live agent as well as the prompt.
	// Restore the actual prior loadout only once the whole run has settled;
	// an approval must not unlock writes in the middle of a tool batch.
	function restoreTools() {
		if (!previous) return;
		const baseline = previous.tools;
		previous = undefined;
		const current = pi.getActiveTools();
		if (current.every(name => ALLOWED_TOOLS.has(name)) &&
			(current.length !== baseline.length || current.some(name => !baseline.includes(name)))) {
			pi.setActiveTools(baseline);
		}
	}

	function reviewState(state: "waiting" | "running") {
		if (state === "waiting") activity("waiting", "Plan review", "Approve, revise or cancel");
		else activity("running", "Plan mode", "Read-only");
	}

	pi.registerTool({
		name: "present_plan",
		label: "Present plan",
		description: "Submit a concise proposed plan to the user for explicit review. In plan mode the user chooses Approve, Revise or Cancel. Only Approve ends read-only plan mode; Revise and Cancel keep it on. Do not call outside plan mode.",
		promptSnippet: "Submit your read-only plan for explicit user approval",
		promptGuidelines: ["present_plan requires explicit user approval; only Approve exits plan mode, while Revise and Cancel keep it read-only."],
		parameters,
		defaultActive: false,
		// Pi projects the current hidden set over *all* past tool deltas. Keep
		// script-only declarations hidden there even while Codemode is absent.
		prepareLoadout: () => previous && { hiddenDeclarations: previous.hidden },
		async execute(_id, input: PresentPlanInput, signal, _update, ctx) {
			if (!mode) return result("Plan mode is not active. Use /plan on before presenting a plan.", "invalid", true);
			if (!input.plan.trim()) return result("Plan cannot be empty. Describe the proposed steps, files and verification.", "invalid", true);
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				return result("Plan approval requires the interactive Pi TUI. Plan mode is still on; run /plan off to exit read-only mode.", "unavailable", true);
			}
			const review = mode;
			const parent = signal ?? ctx.signal;
			const cancel = parent ? AbortSignal.any([review.signal, parent]) : review.signal;
			reviewState("waiting");
			let decision: Awaited<ReturnType<typeof reviewPlan>>;
			try {
				decision = await reviewPlan(ctx.ui, input.plan, cancel);
			} catch (error) {
				if (review === mode) reviewState("running");
				throw error;
			}
			// A late approval must never end a new Plan after /plan off → on.
			if (review !== mode) {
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
				if (!mode) return notify(ctx, "Plan mode is already off.");
				leave(ctx, "off");
				return notify(ctx, "Plan mode off — full tools return on the next message.");
			}
			if (lower === "on") {
				if (mode) return notify(ctx, "Plan mode is already on — read-only tools only.");
				enter(ctx);
				return notify(ctx, "Plan mode on — read-only tools only. Use /plan off to exit.");
			}
			enter(ctx);
			if (!canEditDraft(ctx)) return notify(ctx, "Plan mode on — task not inserted. Prefilling the editor requires the interactive TUI.", "warning");
			const draft = ctx.ui.getEditorText();
			ctx.ui.setEditorText(draft.trim() ? draft + "\n\n" + raw : raw);
			notify(ctx, "Plan mode on — task placed in the editor. Submit when ready.");
		},
	});

	pi.on("before_agent_start", (event) => {
		if (!mode) return;
		const options = event.systemPromptOptions;
		previous ??= {
			tools: [...pi.getActiveTools()],
			// Codemode "only" hides even read. Those tools need direct access here.
			hidden: options.hiddenTools.filter(name => !ALLOWED_TOOLS.has(name)),
		};
		const tools = filterTools(options.selectedTools);
		options.selectedTools.splice(0, options.selectedTools.length, ...tools);
		// Earlier hooks may already have advertised scripts. A later native
		// Codemode hook checks the live tools, not options.selectedTools.
		delete options.sections.codemode;
		delete options.sections.script_tools;
		delete options.sections.diagnostics;
		if (previous.tools.includes("codemode")) pi.setActiveTools(tools);
		if (!options.promptGuidelines.includes(PLAN_GUIDELINE)) options.promptGuidelines.push(PLAN_GUIDELINE);
	});
	pi.on("agent_settled", restoreTools);

	pi.on("tool_call", (event) => {
		if ((!mode && !previous) || ALLOWED_TOOLS.has(event.toolName)) return;
		return { block: true, reason: blockedReason(event.toolName) };
	});

	pi.on("session_start", (_event, ctx) => leave(ctx, "reset"));
	onBranchChange(pi, (_event, ctx) => { restoreTools(); leave(ctx, "reset"); });
	pi.on("session_shutdown", (_event, ctx) => { restoreTools(); leave(ctx, "shutdown"); });
}
