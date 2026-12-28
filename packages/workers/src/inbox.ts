import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** A report is input for the coordinating model, not a new task after it finishes.
 * Register the costly boundary hook only while there's mail. Pi persists the
 * entire batch after tool results and before preparing the next model request. */
export function workerInbox(pi: ExtensionAPI, customType: string) {
	let batch: string[] = [];
	let unsubscribe: (() => void) | undefined;

	function drain() {
		unsubscribe?.();
		unsubscribe = undefined;
		const content = batch.join("\n\n");
		batch = [];
		return content;
	}

	function wake(content: string) {
		pi.sendMessage({ customType, display: true, content }, { triggerTurn: true, deliverAs: "steer" });
	}

	function send(ctx: ExtensionContext, content: string) {
		if (ctx.signal?.aborted) return;
		if (ctx.isIdle()) return wake(content);
		batch.push(content);
		if (unsubscribe) return;
		unsubscribe = pi.on("turn_end", (event, context) => {
			const content = drain();
			if (!content || context.signal?.aborted || event.outcome === "aborted") return;
			// A continuation is satisfied by a natural next step. Do not retry
			// provider errors or displace entries proposed by other extensions.
			return {
				entries: [...event.entries, { type: "custom_message", customType, display: true, content }],
				...(event.outcome === "completed" ? { continue: true } : {}),
			};
		});
	}

	// A reply can arrive after the final turn_end hook has already run.
	function settled(aborted: boolean) {
		const late = drain();
		if (late && !aborted) wake(late);
	}

	return { send, settled, reset: drain };
}
