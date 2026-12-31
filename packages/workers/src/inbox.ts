import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createInbox } from "@nothankyouzzz/pi-kit/extension";

/** Only reports approved for delivery by the owning team enter this inbox. */
export function workerInbox(pi: ExtensionAPI, customType: string) {
	const inbox = createInbox(pi, {
		customType, idle: "wake",
		overflow: count => `[${count} further worker reports omitted from this turn. Check the board or ask workers to resend.]`,
	});
	let serial = 0;
	let active: ExtensionContext | undefined;
	return {
		send(ctx: ExtensionContext, content: string) {
			if (ctx.signal?.aborted) return;
			if (ctx.isIdle()) return inbox.wake(content);
			active = ctx;
			inbox.enqueue(String(++serial), () => content, Buffer.byteLength(content) + 2);
		},
		settled(aborted: boolean) {
			if (active) inbox.settled(active, aborted);
			active = undefined;
		},
		reset() { active = undefined; inbox.reset(); },
	};
}
