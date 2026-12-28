import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { footerStatuses } from "@nothankyouzzz/pi-contracts";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { labels } from "./layout.ts";

export interface Snapshot {
	values: Map<string, string>;
	notices: string[];
}

function tokens(n: number) {
	if (n < 1000) return String(n);
	const unit = n >= 1e6 ? 1e6 : 1e3;
	return (n / unit).toFixed(n < 10 * unit ? 1 : 0) + (unit === 1e6 ? "M" : "k");
}

export function shortPath(dir: string, home = homedir()) {
	const path = relative(home, dir);
	if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) return dir;
	return path ? "~" + sep + path : "~";
}

function sessionStats(ctx: ExtensionContext) {
	let input = 0, output = 0, cost = 0, hit: number | undefined;
	function add(usage?: Usage) {
		if (!usage) return;
		input += usage.input + usage.cacheRead + usage.cacheWrite;
		output += usage.output;
		cost += usage.cost.total;
	}
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") add(entry.usage);
		else if (entry.type === "message" && entry.message.role === "toolResult") add(entry.message.usage);
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const u = entry.message.usage;
			add(u);
			const prompt = u.input + u.cacheRead + u.cacheWrite;
			hit = prompt ? u.cacheRead / prompt * 100 : undefined;
		}
	}
	return { input, output, cost, hit, context: ctx.getContextUsage() };
}

// Session totals and context projection both walk history. Pi can render
// several times per token; only re-read history when the session changes.
export function makeSource(pi: ExtensionAPI, ctx: ExtensionContext, footer: ReadonlyFooterDataProvider) {
	const sm = ctx.sessionManager;
	let cached: ReturnType<typeof sessionStats> | undefined;
	let cursor: unknown[] = [];
	return (): Snapshot => {
		const model = ctx.model;
		const now = [sm.getSessionId(), sm.getLeafId(), model?.provider, model?.id, model?.contextWindow];
		if (!cached || now.some((value, i) => value !== cursor[i])) {
			cached = sessionStats(ctx);
			cursor = now;
		}

		const { speed, usage, other } = footerStatuses(footer.getExtensionStatuses(), model?.provider);
		const { components, notices } = statusline.read(other);
		const values = new Map<string, string>();
		for (const [id, text] of components) if (!labels.has(id) || id === "ttft" || id === "tps") values.set(id, text);

		const branch = footer.getGitBranch();
		const name = sm.getSessionName();
		values.set("cwd", shortPath(sm.getCwd()));
		if (branch) values.set("git", `(${branch})`);
		if (name) values.set("session", name);
		if (model && footer.getAvailableProviderCount() > 1) values.set("provider", `(${model.provider})`);
		values.set("model", model?.id || "no-model");
		if (model?.reasoning) {
			const level = pi.getThinkingLevel();
			values.set("thinking", level === "off" ? "thinking off" : level);
		}
		if (speed) values.set("speed", speed);

		const { input, output, cost, hit, context } = cached;
		const size = context?.contextWindow ?? model?.contextWindow;
		if (size) {
			const percent = context?.percent;
			const limit = (percent == null ? "?" : percent.toFixed(1) + "%") + "/" + tokens(size);
			const text = limit + (pi.getSettings().compaction?.enabled === false ? " (manual)" : "");
			const color = (percent ?? 0) > 90 ? "error" : "warning";
			values.set("context", (percent ?? 0) > 70 ? ctx.ui.theme.fg(color, text) : text);
		}
		if (input) values.set("input", "↑ " + tokens(input));
		if (output) values.set("output", "↓ " + tokens(output));
		if (hit !== undefined) values.set("cache", "CH " + hit.toFixed(1) + "%");
		const price = cost > 0 ? "$" + cost.toFixed(cost < 10 ? 3 : 2) : undefined;
		if (price) values.set("cost", price);
		if (usage) values.set("quota", usage);
		const billing = usage || price;
		if (billing) values.set("usage", billing);
		return { values, notices: notices.sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value) };
	};
}
