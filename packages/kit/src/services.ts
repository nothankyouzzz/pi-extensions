import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as contracts from "@nothankyouzzz/pi-contracts";
import type { ArtifactSource, HarnessServices } from "@nothankyouzzz/pi-contracts";

type Host = Pick<ExtensionAPI, "events">;
type Channel = keyof HarnessServices;

// Older Pi processes can retain a pre-upgrade compiled Contracts module.
// Keep the two wire-compatible fallbacks here, not in each consumer.
const provide: typeof contracts.provide = contracts.provide ?? ((pi, channel, handler) =>
	pi.events?.on?.(channel, receive => { if (typeof receive === "function") receive(handler); }));
const discover: typeof contracts.discover = contracts.discover ?? function<T extends (...args: never[]) => unknown>(pi: Host, channel: string) {
	let found: T | undefined;
	pi.events?.emit?.(channel, (handler: T) => { if (typeof handler === "function") found ??= handler; });
	return found;
};

export function offer<K extends Channel>(pi: Host, channel: K, handler: HarnessServices[K]) {
	return provide(pi, channel, handler);
}

export function service<K extends Channel>(pi: Host, channel: K) {
	return discover<HarnessServices[K]>(pi, channel);
}

// A reference records what was created, not a promise of ongoing retention.
// Callers still check authorization before exposing any output.
export function artifactState(pi: Pick<ExtensionAPI, "events" | "getActiveTools">, id: string, source: ArtifactSource) {
	const owner = service(pi, "pi.artifacts.source.v1");
	if (!owner) return "unavailable";
	const actual = owner(id);
	if (!actual) return "expired";
	const active = pi.getActiveTools();
	return actual === source && active.includes(source) && active.includes("artifacts__read") ? "available" : "unavailable";
}
