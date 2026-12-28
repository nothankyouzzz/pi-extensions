import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const channel = "pi.selection.v1";
type Open = (ctx: ExtensionCommandContext, source: { text: string; label: string }) => Promise<void>;

/** Discover the optional picker without broadcasting any selected text. */
export function selectionPicker(pi: Host) {
	return discover<Open>(pi, channel);
}

export function offerSelection(pi: Host, open: Open) {
	return provide(pi, channel, open);
}
