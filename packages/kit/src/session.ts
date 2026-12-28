import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Invalidate pending UI work on branch/session changes. Do not retain a
 * session manager reference: Pi can supply a live facade over a new session. */
export function sessionGuard(pi: Pick<ExtensionAPI, "on">, close?: () => void) {
	let generation = 0;
	function reset() { generation++; close?.(); }
	pi.on?.("session_tree", reset);
	pi.on?.("session_shutdown", reset);
	return (ctx: Pick<ExtensionContext, "cwd" | "sessionManager" | "signal">) => {
		try {
			const { cwd, signal } = ctx;
			if (!cwd) return;
			const token = generation;
			const id = ctx.sessionManager.getSessionId?.();
			const current = () => {
				try { return generation === token && ctx.cwd === cwd && ctx.sessionManager.getSessionId?.() === id; }
				catch { return false; }
			};
			return { cwd, signal, current };
		} catch { return; }
	};
}
