import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type { Turn } from "../src/collector.ts";

export const message: AssistantMessage = {
	role: "assistant", provider: "one", model: "quick", api: "openai-responses", stopReason: "stop",
	timestamp: 1_700_000_000_000, content: [{ type: "text", text: "private answer" }],
	usage: {
		input: 12, output: 100, cacheRead: 34, cacheWrite: 56, reasoning: 78, totalTokens: 202,
		cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
	},
};

export const legacy: Turn = {
	timestamp: message.timestamp, provider: "one", model: "quick", effort: "high",
	ttftMs: 1_200, ttfaMs: 1_900, headersMs: 300, httpStatus: 200, totalMs: 3_200, decodeMs: 2_000,
	inputTokens: 12, outputTokens: 100, cacheReadTokens: 34, cacheWriteTokens: 56, reasoningTokens: 78,
	decodeTps: 50, e2eTps: 31.25, stopReason: "stop", costUsd: 0.3, estimatedUnits: 50,
};

export function saved(data: unknown = legacy): CustomEntry {
	return { type: "custom", id: "saved", parentId: null, timestamp: "", customType: "model-metrics-turn", data };
}
