import {
	DEFAULT_COMPACTION_SETTINGS, estimateTokens, type CompactionEntry, type CompactionResult,
	type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isWorker, workerRefusal } from "@nothankyouzzz/pi-contracts";
import type { Target } from "../routes.ts";
import { codex, portable, type NativeState } from "./codex.ts";

type Checkpoint = { entry: CompactionEntry; state: NativeState };
type Transfer = { entryId: string; target: Target };
type Handoff =
	| { phase: "idle" }
	| { phase: "confirming" | "converting"; transfer: Transfer }
	| { phase: "pending"; transfer: Transfer; result: CompactionResult };

function sameRoute(a: Target | undefined, b: Target | undefined) {
	return a?.provider === b?.provider && a?.id === b?.id && a?.api === b?.api && a?.baseUrl === b?.baseUrl;
}

// Approval covers exactly one branch and destination. Check after each await,
// before spending quota or letting the result become part of the session.
export function guardRequest(ctx: ExtensionContext) {
	const leaf = ctx.sessionManager.getLeafId();
	const target = ctx.model;
	return () => {
		if (ctx.sessionManager.getLeafId() !== leaf || !sameRoute(ctx.model, target)) {
			throw new Error("Session or model changed during compaction");
		}
	};
}

export function confirmHandoff(ctx: ExtensionContext, state: NativeState) {
	return ctx.mode === "tui" && ctx.ui.confirm("Convert Codex context?",
		`Use ${state.model} to generate a portable summary before continuing with ${ctx.model?.provider}/${ctx.model?.id}? This uses Codex quota.`);
}

function compactTail(ctx: ExtensionContext) {
	return new Promise<boolean>((resolve, reject) => ctx.compact({
		onComplete: () => resolve(true),
		onError: error => /^(Nothing to compact|Already compacted)/.test(error.message) ? resolve(false) : reject(error),
	}));
}

async function convert(pi: ExtensionAPI, ctx: ExtensionContext, current: Checkpoint, target: Target) {
	const guard = guardRequest(ctx);
	const settings = pi.getSettings().compaction;
	const override = settings?.modelOverrides?.[`${target.provider}/${target.id}`];
	const keep = override?.keepRecentTokens ?? settings?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
	let tokensBefore = 0, tailTokens = 0;
	for (const message of ctx.sessionManager.buildSessionProjection().messages) {
		const tokens = estimateTokens(message);
		tokensBefore += tokens;
		if (message.role !== "system" && message.role !== "compactionSummary") tailTokens += tokens;
	}

	// Long tail: Pi invokes session_before_compact and commits the result itself.
	// Short tail: Pi refuses compaction; translate only the encrypted prefix.
	if (tailTokens >= keep) {
		if (await compactTail(ctx)) return;
		guard();
	}
	const summary = await portable(ctx, current.state, AbortSignal.timeout(180_000));
	return { ...summary, tokensBefore, firstKeptEntryId: current.entry.firstKeptEntryId };
}

export function createHandoff(pi: ExtensionAPI, active: (ctx: ExtensionContext) => Checkpoint | undefined) {
	let state: Handoff = { phase: "idle" };

	function matches(transfer: Transfer, entryId: string, model: Target | undefined) {
		return transfer.entryId === entryId && sameRoute(transfer.target, model);
	}

	function pending(entryId: string, model: Target | undefined) {
		if (state.phase === "pending" && matches(state.transfer, entryId, model)) return state.result;
	}

	let unsubscribe: (() => void) | undefined;
	function reset() {
		unsubscribe?.();
		unsubscribe = undefined;
		state = { phase: "idle" };
	}
	pi.on("session_tree", reset);
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("agent_settled", () => { if (state.phase === "pending") reset(); });

	pi.on("input", async (event, ctx) => {
		async function stop() {
			if (event.source === "rpc" && isWorker()) {
				// Await acknowledgement before Pi sends a successful handled ACK.
				// A disconnected host must not turn a refusal into a model call.
				try { await workerRefusal?.(pi)?.("checkpoint-handoff"); } catch { /* still consume the prompt */ }
			}
			if (ctx.mode === "tui" && event.source === "interactive" && !ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
			return { action: "handled" } as const;
		}
		if (state.phase === "confirming" || state.phase === "converting") return stop();
		try {
			const current = active(ctx);
			const target = ctx.model;
			if (current && pending(current.entry.id, target)) return;
			reset();
			if (!current || codex(target, current.state)) return;
			if (!target || event.source !== "interactive" || ctx.mode !== "tui" || !ctx.isIdle()) {
				ctx.ui.notify("This session needs an interactive Codex handoff.", "warning");
				return stop();
			}

			const guard = guardRequest(ctx);
			const transfer = { entryId: current.entry.id, target };
			state = { phase: "confirming", transfer };
			if (!await confirmHandoff(ctx, current.state)) return stop();
			guard();
			state = { phase: "converting", transfer };
			const result = await convert(pi, ctx, current, target);
			if (result) {
				guard();
				state = { phase: "pending", transfer, result };
				unsubscribe = pi.on("turn_end", ({ entries }, context) => {
					if (state.phase !== "pending" || state.transfer !== transfer || entries.some(e => e.type === "compaction")) return;
					const current = active(context);
					if (current && matches(transfer, current.entry.id, context.model)) {
						return { entries: [...entries, { type: "compaction", ...result }] };
					}
				});
			}
		} catch {
			ctx.ui.notify("Could not convert the Codex checkpoint. Switch back to the original model or retry.", "error");
			return stop();
		} finally {
			if (state.phase !== "pending") reset();
		}
	});

	return {
		pending,
		approved: (id: string, model: Target | undefined) =>
			state.phase === "converting" && matches(state.transfer, id, model),
	};
}
