import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface UsageSummary {
	/** Input includes cache reads and writes. Reasoning is already part of output. */
	input: number;
	output: number;
	cached: number;
	cost: number;
	sessionHitPercent?: number;
	latestHitPercent?: number;
}

/** Pass getEntries() for all session costs or getBranch() for just the selected path.
 * This is billing usage, not the current context size. No model calls or shared state. */
export function summarizeUsage(entries: readonly SessionEntry[]): UsageSummary {
	let input = 0, output = 0, cached = 0, cost = 0;
	let latestHitPercent: number | undefined;
	function add(usage: Usage | undefined, assistant = false) {
		if (!usage) return;
		const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
		input += prompt;
		cached += usage.cacheRead;
		output += usage.output;
		cost += usage.cost.total;
		if (assistant) latestHitPercent = prompt ? usage.cacheRead / prompt * 100 : undefined;
	}

	for (const entry of entries) {
		if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") add(entry.usage);
		else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") add(message.usage, true);
			else if (message.role === "toolResult") add(message.usage);
		}
	}
	return { input, output, cached, cost, sessionHitPercent: input ? cached / input * 100 : undefined, latestHitPercent };
}
