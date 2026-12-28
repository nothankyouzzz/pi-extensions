import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import {
	convertToLlm, estimateTokens, SettingsManager,
	type CompactionSettings, type ContextUsage, type ExtensionAPI, type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { singleLine } from "@nothankyouzzz/pi-kit/ui";

type Model = Pick<NonNullable<ExtensionCommandContext["model"]>, "provider" | "id" | "contextWindow">;
type Context = Pick<ExtensionCommandContext, "getContextUsage" | "getSystemPrompt" | "getSystemPromptOptions" | "sessionManager"> & {
	model?: Model;
};
type Host = Pick<ExtensionAPI, "getSettings" | "getActiveTools" | "getAllTools">;

function valid(value: number | null | undefined): value is number {
	return value != null && Number.isSafeInteger(value) && value >= 0;
}

function budget(usage: ContextUsage | undefined, model: Model | undefined, settings?: CompactionSettings) {
	const used = valid(usage?.tokens) ? usage.tokens : null;
	const limit = valid(usage?.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow
		: valid(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : null;
	const free = limit === null || used === null ? null : limit - used;
	try {
		// Use Pi's exact provider/model lookup and validation without reading settings files.
		const { enabled, reserveTokens } = SettingsManager.inMemory({ compaction: settings }).getCompactionSettings(model);
		const threshold = !enabled || limit === null ? null : limit - reserveTokens;
		return { used, limit, free, enabled, reserve: reserveTokens, threshold };
	} catch {
		return { used, limit, free, enabled: null, reserve: null, threshold: null };
	}
}

function displayName(name: string) {
	return singleLine(stripTerminalSequences(name).replace(/[\p{Bidi_Control}\u2028\u2029]/gu, "")) || "(unnamed)";
}

function textTokens(content: string) {
	return estimateTokens({ role: "user", content, timestamp: 0 });
}

function declaration(tool?: Tool) {
	if (!tool) return null;
	try {
		const { name, description, parameters } = tool;
		return textTokens(JSON.stringify({ name, description, parameters }));
	} catch {
		// A non-serializable extension schema shouldn't hide the rest of the report.
		return null;
	}
}

const roles = {
	user: "User", assistant: "Assistant", toolResult: "Tool result", custom: "Extension",
	bashExecution: "Shell", compactionSummary: "Compaction summary", branchSummary: "Branch summary",
} as const;

interface Group {
	count: number;
	tokens: number;
}

function group(): Group {
	return { count: 0, tokens: 0 };
}

function add(target: Group, tokens: number, count = 1) {
	target.count += count;
	target.tokens += tokens;
}

function accumulate(groups: Map<string, Group>, label: string, tokens: number) {
	const total = groups.get(label) ?? group();
	add(total, tokens);
	groups.set(label, total);
}

function bySize<T extends { tokens: number | null }>(a: T, b: T) {
	return (b.tokens ?? -1) - (a.tokens ?? -1);
}

function ranked(groups: Map<string, Group>) {
	return Array.from(groups, ([label, counts]) => ({ label, ...counts })).sort(bySize);
}

function conversation(messages: readonly AgentMessage[], blockImages: boolean) {
	const total = group();
	const byRole = new Map<string, Group>();
	const byTool = new Map<string, Group>();
	const items: { label: string; tokens: number }[] = [];
	const calls = group();
	const images = group();
	const thinking = group();
	let redacted = 0;
	for (const source of messages) {
		// The current prompt and declarations replace system checkpoints and patches in our estimate.
		if (source.role === "system") continue;
		const role = roles[source.role];
		// Use Pi's model-facing wrappers for summaries, shell output and custom messages. !! is omitted.
		for (const message of convertToLlm([source])) {
			if (message.role === "system") continue;
			let size = estimateTokens(message);
			let label: string = role;
			if (message.role === "assistant") {
				const reasoning = message.content.filter(part => part.type === "thinking");
				const tools = message.content.filter(part => part.type === "toolCall");
				redacted += reasoning.filter(part => part.redacted).length;
				add(thinking, estimateTokens({ ...message, content: reasoning }), reasoning.length);
				add(calls, estimateTokens({ ...message, content: tools }), tools.length);
				if (tools.length) label += ` · ${tools.length} call${tools.length === 1 ? "" : "s"}`;
			} else if (typeof message.content !== "string") {
				const media = message.content.filter(part => part.type === "image");
				if (media.length) {
					const tokens = estimateTokens({ ...message, content: media });
					add(images, blockImages ? 0 : tokens, media.length);
					if (blockImages) size = estimateTokens({ ...message, content: message.content.filter(part => part.type !== "image") });
					else label += ` · ${media.length} image${media.length === 1 ? "" : "s"}`;
				}
			}
			if (message.role === "toolResult") {
				const name = displayName(message.toolName);
				accumulate(byTool, name, size);
				label += ` · ${name}`;
			}
			add(total, size);
			accumulate(byRole, role, size);
			items.push({ label: `#${total.count} ${label}`, tokens: size });
		}
	}
	return { total, items, roles: ranked(byRole), results: ranked(byTool), calls, images, thinking, redacted, blockImages };
}

export function inspect(pi: Host, ctx: Context) {
	const settings = pi.getSettings();
	const model = ctx.model;
	const modelLabel = model && displayName(`${model.provider}/${model.id}`);
	const usage = budget(ctx.getContextUsage(), model, settings.compaction);
	const projection = ctx.sessionManager.buildSessionProjection();
	const { items, ...messages } = conversation(projection.messages, settings.images?.blockImages === true);
	const system = textTokens(ctx.getSystemPrompt());
	const catalog = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
	const hidden = new Set(ctx.getSystemPromptOptions().hiddenTools);
	const tools = [...new Set(pi.getActiveTools())]
		.filter(name => !hidden.has(name) && catalog.get(name)?.exposure !== "hidden")
		.map(name => ({ label: displayName(name), tokens: declaration(catalog.get(name)) }))
		.sort(bySize);
	const definitions = tools.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0);
	const missing = tools.filter(tool => tool.tokens === null).length;
	const estimate = system + definitions + messages.total.tokens;
	const gap = usage.used === null ? null : usage.used - estimate;
	const heaviest = [
		{ label: "System prompt", tokens: system },
		...tools.map(tool => ({ label: `Definition · ${tool.label}`, tokens: tool.tokens })),
		...items,
	].sort(bySize);
	return { modelLabel, usage, system, tools, definitions, missing, messages, estimate, gap, heaviest };
}

export type Snapshot = ReturnType<typeof inspect>;
