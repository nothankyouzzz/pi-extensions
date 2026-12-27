import { isWorker } from "@nothankyouzzz/pi-contracts";
import { getIdentityHeaders, isModelType, type AnyModel, type Provider, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { CODEX, OPENAI, route } from "../routes.ts";
import { catalogKey, readCache, saveCache } from "./cache.ts";
import { parseCatalog } from "./models.ts";

const freshness = 5 * 60_000;
const noTiers: ReadonlySet<string> = new Set();

function baselineFor(provider: Provider, stored: RefreshModelsContext["stored"]) {
	const base = provider.getAllModels?.() ?? provider.getModels();
	if (!stored?.lastModified || stored.lastModified <= (getBuiltinModelDataGeneratedAt() ?? 0)) return base;
	const key = (m: AnyModel) => `${m.type ?? "chat"}:${m.id}`;
	const merged = new Map(base.map(m => [key(m), m]));
	for (const model of stored.models) if (model.provider === provider.id) merged.set(key(model), model);
	return [...merged.values()];
}

// Pi owns refresh scheduling, cancellation, credential renewal, and models.json.
// Account data never overwrites Pi's shared, provider-only model store.
export class Catalog {
	private readonly base: Provider;
	private readonly changed: (accountChanged: boolean) => void;
	private baseline: readonly AnyModel[];
	private scope?: string;
	private snapshot?: ReturnType<typeof parseCatalog> & { checked: number; etag?: string };

	constructor(base: Provider, changed: (accountChanged: boolean) => void) {
		this.base = base;
		this.changed = changed;
		this.baseline = baselineFor(base, undefined);
	}

	tiers(id: string) {
		// An omitted model must not regain an offline tier after a live refresh.
		if (this.snapshot) return this.snapshot.tiers.get(id) ?? noTiers;
	}

	all(): readonly AnyModel[] {
		const models = this.snapshot?.models;
		if (!models) return this.baseline;
		// Keep hidden built-ins addressable by id for existing sessions and handoff.
		return [...models.values(), ...this.baseline.filter(m => !isModelType(m, "chat") || !models.has(m.id))];
	}

	visible(model: AnyModel) {
		return !this.snapshot || !isModelType(model, "chat") || !route(model) ||
			this.snapshot.models.has(model.id) || !this.baseline.some(m => m.id === model.id);
	}

	private async restore(ctx: RefreshModelsContext, scope: string | undefined) {
		const baseline = baselineFor(this.base, ctx.stored);
		// Invalidate the previous login *before* disk I/O. The first binding
		// isn't a logout: a fast WebSocket may already have reported usage.
		const accepted = await ctx.publish({ update: () => {
			this.baseline = baseline;
			if (this.scope === scope) return;
			const switching = this.scope !== undefined;
			this.scope = scope;
			this.snapshot = undefined;
			if (switching) this.changed(true);
		} });
		if (!accepted || !scope || this.snapshot) return accepted;

		const cached = await readCache(this.base.id, scope, ctx.signal);
		if (!cached) return true;
		let restored: ReturnType<typeof parseCatalog>;
		try { restored = parseCatalog(this.base, baseline, cached); }
		catch { return true; } // A malformed cache never prevents an online refresh.
		return ctx.publish({ update: () => {
			// A disk hit powers offline use; revalidate on the next online refresh.
			this.snapshot = { ...restored, checked: 0 };
			this.changed(false);
		} });
	}

	async refresh(ctx: RefreshModelsContext) {
		const { credential, signal } = ctx;
		const codex = this.base.id === "openai-codex";
		const endpoint = codex ? CODEX : OPENAI;
		const auth = credential?.type === "oauth" && ctx.baseUrl === endpoint ? credential : undefined;
		const scope = auth?.access ? catalogKey(endpoint, auth) : undefined;
		if (signal.aborted) return;
		if (!ctx.allowNetwork || scope !== this.scope) {
			if (!await this.restore(ctx, scope)) return;
		}
		if (!ctx.allowNetwork || isWorker() || signal.aborted || !auth || !scope) return;
		const previous = this.snapshot;
		if (!ctx.force && previous?.checked && Date.now() - previous.checked < freshness) return;

		const url = codex ? `${CODEX}/codex/models?client_version=${encodeURIComponent(VERSION)}` : `${OPENAI}/models`;
		const headers: Record<string, string> = {
			...getIdentityHeaders({ provider: this.base.id, baseUrl: endpoint }, { version: VERSION }),
			accept: "application/json", authorization: `Bearer ${auth.access}`,
		};
		if (codex) {
			headers.originator = "pi";
			if (typeof auth.accountId === "string") headers["chatgpt-account-id"] = auth.accountId;
		}
		if (previous?.etag) headers["if-none-match"] = previous.etag;
		const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
		const unchanged = response.status === 304 && previous;
		if (!unchanged && !response.ok) {
			await response.body?.cancel();
			throw new Error(`${this.base.name} model list: HTTP ${response.status}`);
		}
		const checked = Date.now();
		const data = unchanged || parseCatalog(this.base, this.baseline, await response.json().catch(() => {
			throw new Error(`${this.base.name} returned an invalid model list`);
		}));
		const next = { ...data, checked, etag: response.headers.get("etag") ?? (unchanged ? previous.etag : undefined) };
		const accepted = await ctx.publish({ update: () => {
			this.snapshot = next;
			if (!unchanged) this.changed(false);
		} });
		if (accepted && !signal.aborted && this.snapshot === next) {
			await saveCache(this.base.id, scope, checked, next.offers, signal);
		}
	}
}
