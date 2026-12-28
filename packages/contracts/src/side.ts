import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const channel = "pi.side-editor.v1";
type Open = (ctx: ExtensionCommandContext, draft: string) => Promise<boolean>;

/** Discover the optional editor without publishing the draft or host context. */
export async function askSideQuestion(pi: Host, ctx: ExtensionCommandContext, draft: string) {
	const open = discover<Open>(pi, channel);
	return open ? open(ctx, draft) : false;
}

/** Only prefill: an explicit user submission is required before dispatch. */
export function offerSideEditor(pi: Host, open: Open) {
	return provide(pi, channel, open);
}
