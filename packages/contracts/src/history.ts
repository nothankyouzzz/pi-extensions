import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const channel = "pi.visible-history.v1";
type Open = (ctx: ExtensionCommandContext, id: string) => Promise<void>;

/** Discover a local viewer. Never publish entry text, session paths or the host context. */
export function offerHistory(pi: Host, open: Open) {
	return provide(pi, channel, open);
}

export async function openHistory(pi: Host, ctx: ExtensionCommandContext, id: string) {
	const open = discover<Open>(pi, channel);
	if (!open) return false;
	await open(ctx, id);
	return true;
}
