import { isModelType, type StreamOptions } from "@earendil-works/pi-ai";
import { capabilities, type CapableProvider } from "@nothankyouzzz/pi-contracts";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Catalog } from "./catalog/index.ts";
import { scopeOf } from "./catalog/cache.ts";
import { prepareSideContext, registerCompaction } from "./compact/index.ts";
import { fromEvent, fromHeaders } from "./usage/limits.ts";
import { route, type ChatModel } from "./routes.ts";
import { registerSpeed } from "./speed.ts";
import { registerUsage } from "./usage/index.ts";

export default function openai(pi: ExtensionAPI) {
	let session: ExtensionContext | undefined;
	pi.on("session_start", (_, ctx) => { session = ctx; });
	pi.on("session_shutdown", () => { session = undefined; });

	const catalogs = new Map<string, Catalog>();
	const replay = registerCompaction(pi);
	const speed = registerSpeed(pi, model => catalogs.get(model.provider)?.tiers(model.id));
	const usage = registerUsage(pi);

	// Pi's agent sets the session identifier; compaction, summaries and SDK
	// callers use separate request contexts. Never accelerate those by accident.
	function instrument<T extends StreamOptions>(model: ChatModel, options: T | undefined): T | undefined {
		const source = route(model);
		if (!options) return options;
		const ctx = session;
		const foreground = ctx && options.sessionId === ctx.sessionManager.getSessionId();
		const tier = foreground && !options.disableContinuation ? speed.request(model) : undefined;
		const report = source === "codex" && ctx?.mode === "tui" && options.apiKey
			? usage.begin(scopeOf(options.apiKey)) : undefined;
		if ((!source && !tier) || (!foreground && !report)) return options;
		return {
			...options,
			async onPayload(payload, target) {
				const replacement = await options.onPayload?.(payload, target);
				const body = replacement === undefined ? payload : replacement;
				if (!foreground) return body;
				const request = replay(ctx, target, body);
				return tier?.apply(request) ?? request;
			},
			onResponse(response, target) {
				if (report) report(fromHeaders(response.headers));
				return options.onResponse?.(response, target);
			},
			onProviderStreamEvent(event, target) {
				if (report) {
					const limit = fromEvent(event);
					if (limit) report([limit]);
				}
				tier?.observe(event);
				return options.onProviderStreamEvent?.(event, target);
			},
		};
	}

	for (const base of builtinProviders()) {
		if (base.id !== "openai" && base.id !== "openai-codex") continue;
		const catalog = new Catalog(base, accountChanged => {
			if (accountChanged && base.id === "openai-codex") usage.clear();
			speed.refresh(base.id);
		});
		catalogs.set(base.id, catalog);
		// Delegate auth, wire format, cancellation, connection reuse, retries,
		// classifiers and pricing to exactly the pi-ai shipped by this host.
		const provider: CapableProvider = {
			...base,
			[capabilities]: {
				getSpeed: model => model.provider === base.id ? speed.getSpeed(model) : undefined,
				...(base.id === "openai-codex" && { prepareSideContext, getUsage: usage.getUsage }),
			},
			getAllModels: () => catalog.all(),
			getModels: () => catalog.all().filter(m => isModelType(m, "chat")),
			filterModels(models, credential) {
				return (base.filterModels?.(models, credential) ?? models).filter(m => catalog.visible(m));
			},
			filterAllModels(models, credential) {
				return (base.filterAllModels?.(models, credential) ?? models).filter(m => catalog.visible(m));
			},
			refreshModels: ctx => catalog.refresh(ctx),
			streamSimple: (model, context, options) => base.streamSimple(model, context, instrument(model, options)),
			stream: (model, context, options) => base.stream(model, context, instrument(model, options)),
		};
		pi.registerProvider(provider);
		// Pi keeps the model runtime across /reload. Do not retain our old
		// callbacks, or remove a replacement registered by another extension.
		pi.on("session_shutdown", (_, ctx) => {
			if (ctx.modelRegistry.getRegisteredNativeProvider(base.id) === provider) {
				pi.unregisterProvider(base.id);
			}
		});
	}
}
