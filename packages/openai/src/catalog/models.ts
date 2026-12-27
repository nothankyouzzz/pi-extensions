import { isModelType, type AnyModel, type Provider, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import { CODEX, OPENAI, record, route, type ChatModel } from "../routes.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function strings(items: unknown, key: string) {
	const values = new Set<string>();
	if (Array.isArray(items)) {
		for (const item of items) {
			const value = record(item) ? item[key] : undefined;
			if (typeof value === "string" && /^[a-z0-9_-]{1,48}$/i.test(value)) values.add(value);
		}
	}
	return [...values];
}

// Project both network and disk data through the same allow-list. Keep only
// the small subset needed to rebuild a model against the current Pi version.
function offer(row: unknown) {
	if (!record(row) || row.visibility !== "list" || typeof row.slug !== "string" ||
		!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(row.slug)) return;
	const size = positive(row.context_window) ? row.context_window : row.max_context_window;
	const percent = row.effective_context_window_percent;
	return {
		slug: row.slug,
		visibility: "list",
		context_window: positive(size) ? size : undefined,
		effective_context_window_percent: positive(percent) && percent <= 100 ? percent : 100,
		max_output_tokens: positive(row.max_output_tokens) ? row.max_output_tokens : undefined,
		input_modalities: Array.isArray(row.input_modalities)
			? row.input_modalities.filter(v => v === "text" || v === "image") : undefined,
		supported_reasoning_levels: strings(row.supported_reasoning_levels, "effort").map(effort => ({ effort })),
		service_tiers: strings(row.service_tiers, "id").map(id => ({ id })),
	};
}

type Offer = NonNullable<ReturnType<typeof offer>>;

function thinking(info: Offer, known?: ChatModel) {
	const efforts = new Set(info.supported_reasoning_levels.map(level => level.effort));
	if (!efforts.size) return {};
	const thinkingLevelMap: ThinkingLevelMap = {};
	for (const level of levels) {
		const value = level === "off" ? "none" : level;
		const alias = known?.thinkingLevelMap?.[level];
		thinkingLevelMap[level] = efforts.has(value) ? value : alias && efforts.has(alias) ? alias : null;
	}
	return { reasoning: levels.some(l => l !== "off" && !!thinkingLevelMap[l]), thinkingLevelMap };
}

function accountModel(provider: Provider, info: Offer, known?: ChatModel): ChatModel | undefined {
	const codex = provider.id === "openai-codex";
	const window = info.context_window
		? Math.floor(info.context_window * info.effective_context_window_percent / 100)
		: known?.contextWindow;
	if (!window || window < 1024) return;
	const maxTokens = Math.min(window, known?.maxTokens ?? window, info.max_output_tokens ?? known?.maxTokens ?? 16384);
	const model: ChatModel = known ?? {
		type: "chat", id: info.slug, name: info.slug, provider: provider.id, baseUrl: codex ? CODEX : OPENAI,
		api: codex ? "openai-codex-responses" : "openai-responses",
		reasoning: false, input: ["text"], contextWindow: window, maxTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		label: "Account catalog · pricing unknown",
	};
	const modalities = info.input_modalities;
	return {
		...model, ...thinking(info, known), contextWindow: window, maxTokens,
		input: !modalities ? model.input : modalities.includes("image") ? ["text", "image"] : ["text"],
	};
}

export function parseCatalog(provider: Provider, baseline: readonly AnyModel[], body: unknown) {
	if (!record(body) || !Array.isArray(body.models)) throw new Error("Missing OpenAI account model list");
	const known = new Map(baseline.filter(m => isModelType(m, "chat")).map(m => [m.id, m]));
	const models = new Map<string, ChatModel>();
	const tiers = new Map<string, Set<string>>();
	const offers: Offer[] = [];
	for (const row of body.models) {
		const info = offer(row);
		if (!info) continue;
		const model = accountModel(provider, info, known.get(info.slug));
		if (!model || !route(model)) continue;
		models.set(model.id, model);
		tiers.set(model.id, new Set(info.service_tiers.map(tier => tier.id)));
		offers.push(info);
	}
	if (!models.size) throw new Error("No usable OpenAI account models");
	return { models, tiers, offers };
}
