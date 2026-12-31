import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { branchScope, compactionGate } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { Type } from "typebox";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
const route = (ctx: ExtensionContext) => JSON.stringify([ctx.sessionManager.getSessionId(), ctx.model?.provider, ctx.model?.id]);

export function registerCompaction(pi: ExtensionAPI) {
	if (isWorker()) return;

	let running = false;
	let prompt = false;
	let epoch = 0;
	let request: { scope: string; focus?: string } | undefined;
	let pending: NodeJS.Immediate | undefined;
	let gate: ReturnType<typeof compactionGate> | undefined;

	function invalidate() {
		epoch++;
		if (pending) clearImmediate(pending);
		pending = undefined;
		request = undefined;
	}

	branchScope(pi, (_, reason) => {
		invalidate();
		running = prompt = false;
		gate?.dispose();
		gate = reason === "shutdown" ? undefined : compactionGate(pi);
	});
	pi.on("model_select", invalidate);
	pi.on("input", invalidate);
	pi.on("session_before_compact", () => {
		// Invalidate outstanding consent, not the error callback of our own idle attempt.
		if (running || pending) invalidate();
	});
	pi.on("ui_prompt_start", () => { prompt = true; });
	pi.on("ui_prompt_end", () => { prompt = false; });
	pi.on("agent_start", () => {
		invalidate();
		running = true;
	});
	pi.on("message_end", ({ message }) => {
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) invalidate();
	});

	pi.registerTool({
		name: "context_compact", label: "Request idle compaction",
		description: "Ask the user to compact once after this run settles (TUI only). Omit focus by default to allow native Codex compaction. A focus requests a text summary like /compact <message>.",
		promptSnippet: "Request confirmed compaction at an idle boundary",
		parameters: Type.Object({
			focus: Type.Optional(Type.String({ description: "Specific points to emphasize in a text summary.", maxLength: 1000 })),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(_id, { focus }, signal, _update, ctx) {
			if (!running || ctx.mode !== "tui" || !ctx.hasUI || !ctx.model) throw new Error("Requires an active interactive Pi run.");
			if (request) return text("Already queued for the end of this run. The approved request is unchanged.");
			const scope = route(ctx), token = epoch;
			const instructions = focus?.trim().replace(/\r\n?/g, "\n") || undefined;
			if (instructions && /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(instructions)) {
				throw new Error("Focus must be plain text.");
			}
			const detail = instructions ? `Text summary instead of native compaction. Focus:\n${instructions}\n\n` : "";
			const allowed = await ctx.ui.confirm("Compact after this run?",
				detail + "One attempt when idle. New input, errors or busy workers cancel it. This can use billable model tokens.",
				{ blockedKind: "question", signal: signal ?? ctx.signal });
			if (!allowed || signal?.aborted || ctx.signal?.aborted || token !== epoch || scope !== route(ctx)) return text("Not queued.");
			request = { scope, focus: instructions };
			return text("Queued, not compacted yet. Continue the task normally.");
		},
	});

	// Manual compact() aborts a live run. Let all settled handlers and their deferred work finish first.
	pi.on("agent_settled", ({ aborted }, ctx) => {
		running = false;
		const approved = request;
		invalidate();
		if (aborted || !approved) return;
		pending = setImmediate(() => {
			pending = undefined;
			if (approved.scope !== route(ctx) || ctx.signal?.aborted) return;
			if (!gate || gate.busy() || prompt || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Skipped compaction: Pi is busy.", "info");
				return;
			}
			const token = epoch;
			const failure = () => {
				if (token === epoch && approved.scope === route(ctx)) ctx.ui.notify("Compaction failed or was cancelled.", "warning");
			};
			try { ctx.compact({ customInstructions: approved.focus, onError: failure }); } catch { failure(); }
		});
	});
}
