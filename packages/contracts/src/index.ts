import { discover, provide, type Host } from "./service.js";
import type { Api, Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import type { CompactionEntry, ExtensionContext, ModelRegistry, SessionProjection } from "@earendil-works/pi-coding-agent";

export { discover, provide } from "./service.js";
export type { HarnessServices, JobWatchEvent, ArtifactSource, ArtifactRef, ArtifactSink, CapturedFile, ChangeRecord } from "./harness.js";

export type ProviderTarget = Pick<Model<Api>, "provider" | "api" | "baseUrl" | "id">;
type Registry = Pick<ModelRegistry, "getRegisteredNativeProvider">;
type PayloadHook = NonNullable<StreamOptions["onPayload"]>;

export interface QuotaWindow {
	readonly minutes?: number;
	readonly left: number; // percent remaining
	readonly reset?: number; // Unix milliseconds
}

export interface QuotaPool {
	readonly id: string;
	readonly windows: readonly QuotaWindow[];
	readonly updated: number; // Unix milliseconds
}

export interface ProviderCapabilities {
	/** Pin an opaque summary to one thread. Never issue a request here. */
	prepareSideContext?(entry: CompactionEntry, model: ProviderTarget): PayloadHook | undefined;
	/** Return detached, in-memory snapshots only; missing is not zero. */
	getUsage?(model: ProviderTarget): readonly QuotaPool[] | undefined;
	getSpeed?(model: ProviderTarget): { selected: string; available: readonly string[]; delivery?: string } | undefined;
}

// The symbol, not the object, is shared across package copies. Pi owns object lifetime.
export const capabilities = Symbol.for("pi.provider.capabilities.v1");
export type CapableProvider = Provider & { [capabilities]?: ProviderCapabilities };

export function providerCapabilities(registry: Registry, id: string) {
	const provider: CapableProvider | undefined = registry.getRegisteredNativeProvider(id);
	return provider?.[capabilities];
}

// A provider may consume an RPC prompt without making a model request. Only
// explicit refusals travel here, never provider diagnostics or prompt data.
const refusal = "pi.worker-input-refusal.v1";
type Refuse = (code: "checkpoint-handoff") => Promise<void>;
export function offerWorkerRefusal(pi: Host, report: Refuse) { return provide(pi, refusal, report); }
export function workerRefusal(pi: Host) { return discover<Refuse>(pi, refusal); }

export interface SideContext {
	readonly messages: SessionProjection["messages"];
	readonly onPayload?: PayloadHook;
}

export function prepareSideContext(registry: Registry, model: ProviderTarget, projection: SessionProjection): SideContext {
	const { messages } = projection;
	const entry = projection.entries[0]?.sourceEntry;
	if (entry?.type !== "compaction") return { messages };

	// Only the owner address is public. Do not pass an opaque entry to a
	// different provider, even for discovery. A missing reader is not text.
	const details = entry.details;
	const managed = details && typeof details === "object" && "nativeCompact" in details;
	if (managed) {
		const ref = details.nativeCompact;
		if (!entry.fromHook || !ref || typeof ref !== "object" || !("provider" in ref) || typeof ref.provider !== "string") {
			throw new Error("Invalid native checkpoint owner.");
		}
		if (ref.provider !== model.provider) throw new Error("Switch back to the original provider or finish the context handoff first.");
	}
	if (!entry.fromHook) return { messages };
	const provider = providerCapabilities(registry, model.provider);
	const onPayload = provider?.prepareSideContext?.(entry, model);
	if (!onPayload) {
		if (managed) throw new Error("This checkpoint requires its original provider extension. Enable it and reload.");
		return { messages };
	}
	if (typeof onPayload !== "function") throw new Error("Invalid side-context capability.");
	return { messages: messages.filter(m => m.role !== "compactionSummary"), onPayload };
}

// Pi's footer statuses are a shared map. Each publisher clears only its own slot.
const slots = { speed: "provider.speed:", usage: "provider.usage:" } as const;
type Slot = keyof typeof slots;
const statusKey = (slot: Slot, provider: string) => slots[slot] + provider;

export function statusPublisher(slot: Slot) {
	let previous: string | undefined;
	return (ctx: { ui: Pick<ExtensionContext["ui"], "setStatus"> }, provider: string | undefined, text?: string) => {
		const key = provider && text ? statusKey(slot, provider) : undefined;
		if (previous && previous !== key) ctx.ui.setStatus(previous, undefined);
		if (key) ctx.ui.setStatus(key, text);
		previous = key;
	};
}

export function footerStatuses(statuses: ReadonlyMap<string, string>, provider?: string) {
	const read = (slot: Slot) => provider ? statuses.get(statusKey(slot, provider)) : undefined;
	const other = [...statuses].filter(([key]) => !key.startsWith(slots.speed) && !key.startsWith(slots.usage));
	return { speed: read("speed"), usage: read("usage"), other };
}

/** A child is never an interactive parent, even if a test host supplies a TUI. */
export function isWorker(env: NodeJS.ProcessEnv = process.env) {
	return env.PI_AGENT_ROLE === "worker" || !!env.PI_SUBAGENT_ID || !!env.PI_SWARM_MEMBER;
}
