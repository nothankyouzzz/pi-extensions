import type { ExtensionAPI, ExtensionContext, SessionTreeEvent } from "@earendil-works/pi-coding-agent";

type Host = Pick<ExtensionAPI, "on">;
type ResetReason = "session" | "tree" | "shutdown";
type Reset = (ctx: ExtensionContext, reason: ResetReason, signal: AbortSignal) => void | Promise<void>;

/** A tree notification is not necessarily a branch change. Old hosts without
 * leaf IDs cannot prove the branch is unchanged, so invalidate conservatively. */
export function onBranchChange(pi: Host, run: (event: SessionTreeEvent, ctx: ExtensionContext) => void | Promise<void>) {
	return pi.on?.("session_tree", (event, ctx) => {
		if (event?.oldLeafId !== undefined && event.oldLeafId === event.newLeafId) return;
		return run(event, ctx);
	});
}

/** One lifetime per real branch, independent of turn completion and compaction.
 * Abort outstanding operations before cleanup. Async starters must check the
 * supplied signal after awaiting work and before publishing a replacement. */
export function branchScope(pi: Host, reset?: Reset) {
	let current = new AbortController();
	function rotate(ctx: ExtensionContext, reason: ResetReason) {
		const previous = current;
		current = new AbortController();
		if (reason === "shutdown") current.abort();
		previous.abort();
		return reset?.(ctx, reason, current.signal);
	}
	pi.on?.("session_start", (_, ctx) => rotate(ctx, "session"));
	onBranchChange(pi, (_, ctx) => rotate(ctx, "tree"));
	pi.on?.("session_shutdown", (_, ctx) => rotate(ctx, "shutdown"));
	return () => current.signal;
}

/** Never retain the session manager itself: Pi can supply a live facade. */
export function sessionGuard(pi: Host, close?: () => void) {
	const lifetime = branchScope(pi, close);
	return (ctx: Pick<ExtensionContext, "cwd" | "sessionManager" | "signal">) => {
		try {
			const { cwd, signal } = ctx;
			const branch = lifetime();
			if (!cwd || branch.aborted) return;
			const ioSignal = signal ? AbortSignal.any([branch, signal]) : branch;
			const id = ctx.sessionManager.getSessionId?.();
			const current = () => {
				try { return !branch.aborted && ctx.cwd === cwd && ctx.sessionManager.getSessionId?.() === id; }
				catch { return false; }
			};
			return { cwd, signal, current, ioSignal };
		} catch { return; }
	};
}
