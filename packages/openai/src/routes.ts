import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderTarget as Target } from "@nothankyouzzz/pi-contracts";

export type { Target };
export type ChatModel = Model<Api>;
export const CODEX = "https://chatgpt.com/backend-api";
export const OPENAI = "https://api.openai.com/v1";

// Provider IDs alone are not a trust boundary: models.json can replace the endpoint.
export function route(model: Target) {
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses" && model.baseUrl === CODEX) return "codex";
	if (model.provider === "openai" && model.api === "openai-responses" && model.baseUrl === OPENAI) return "openai";
}

export function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
