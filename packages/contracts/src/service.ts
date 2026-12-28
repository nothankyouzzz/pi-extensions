import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Host = Pick<ExtensionAPI, "events">;
type Service = (...args: never[]) => unknown;

/** Discover a local callable, never send its arguments over the shared bus.
 * Resolve afresh per request so a disposed extension cannot stay registered. */
export function discover<T extends Service>(pi: Host, channel: string) {
	let current: T | undefined;
	pi.events?.emit?.(channel, (offer: unknown) => {
		if (typeof offer === "function") current ??= offer as T;
	});
	return current;
}

export function provide(pi: Host, channel: string, handler: Service) {
	return pi.events?.on?.(channel, receive => {
		if (typeof receive === "function") receive(handler);
	});
}
