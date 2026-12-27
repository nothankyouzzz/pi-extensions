import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { providerCapabilities, type QuotaPool } from "@nothankyouzzz/pi-contracts";
import { route } from "../routes.ts";
import { expires } from "./store.ts";

export function duration(minutes: number) {
	if (minutes % 1440 === 0) return `${minutes / 1440}d`;
	if (minutes % 60 === 0) return `${minutes / 60}h`;
	return `${minutes}m`;
}

export function remaining(percent: number) {
	return percent > 0 && percent < 1 ? "<1%" : Math.floor(percent) + "%";
}

function sessionStats(ctx: ExtensionContext) {
	let input = 0, cached = 0, output = 0, cost = 0;
	function add(usage?: Usage) {
		if (!usage) return;
		input += usage.input + usage.cacheRead + usage.cacheWrite;
		cached += usage.cacheRead;
		output += usage.output;
		cost += usage.cost.total;
	}
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") add(entry.usage);
		else if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) add(entry.message.usage);
	}
	const hit = input ? (cached / input * 100).toFixed(1) + "%" : "—";
	return [
		`Input            ${input.toLocaleString("en-US")}   ·   ${hit} cached`,
		`Output           ${output.toLocaleString("en-US")}`,
		`Estimated cost   $${cost.toFixed(2)}`,
	];
}

function elapsed(ms: number) {
	const min = Math.max(0, Math.floor(ms / 60000));
	if (min >= 1440) return `${Math.floor(min / 1440)}d ${Math.floor(min % 1440 / 60)}h`;
	if (min >= 60) return `${Math.floor(min / 60)}h ${min % 60}m`;
	return min ? `${min}m` : `${Math.max(0, Math.floor(ms / 1000))}s`;
}

function describe(limit: QuotaPool, now: number) {
	const lines = [`${limit.id === "codex" ? "Codex" : limit.id}  ·  updated ${elapsed(now - limit.updated)} ago`];
	for (const window of limit.windows) {
		const name = window.minutes ? duration(window.minutes) : "Limit";
		if (expires(limit, window) <= now) {
			lines.push(`${name}   stale · waiting for the next response`);
			continue;
		}
		const full = Math.round(window.left / 5);
		lines.push(`${name.padEnd(6)}${"█".repeat(full)}${"░".repeat(20 - full)}  ${remaining(window.left)} left`);
		if (window.reset) {
			const when = new Date(window.reset).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
			lines.push(`       Resets in ${elapsed(window.reset - now)} · ${when}`);
		}
	}
	return lines;
}

export async function showUsage(ctx: ExtensionCommandContext) {
	const model = ctx.model;
	if (ctx.mode !== "tui" || !ctx.hasUI || !model) return;
	const source = route(model);
	let heading = model.provider;
	if (source === "codex") heading = "OpenAI Codex";
	if (source === "openai") heading = ctx.modelRegistry.isUsingOAuth(model) ? "OpenAI · ChatGPT plan" : "OpenAI · API key";
	const now = Date.now();
	const rows = [heading, ""];
	const pools = providerCapabilities(ctx.modelRegistry, model.provider)?.getUsage?.(model);
	if (pools?.length) {
		for (const limit of pools) rows.push(...describe(limit, now), "");
	} else if (source) {
		rows.push(source === "codex" ? "No quota reported yet · updates on responses" : "No Codex quota on this route", "");
	}
	rows.push("Session · all models", ...sessionStats(ctx));
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		let offset = 0;
		return {
			invalidate() {},
			handleInput(key) {
				if (matchesKey(key, "escape") || matchesKey(key, "enter") || key === "q") return done();
				if (key === "j" || matchesKey(key, "down")) offset++;
				if (key === "k" || matchesKey(key, "up")) offset--;
				tui.requestRender();
			},
			render(width) {
				const height = Math.max(1, tui.terminal.rows - 7);
				offset = Math.max(0, Math.min(offset, rows.length - height));
				const line = (s: string) => truncateToWidth("  " + s, width);
				const rule = theme.fg("border", "─".repeat(width));
				const hint = (height < rows.length ? "↑/↓ scroll · " : "") + "Esc close";
				return [rule, ...rows.slice(offset, offset + height).map(s =>
					line(s === heading || s.startsWith("Session ·") ? theme.fg("accent", s) : s)),
					line(theme.fg("dim", hint)), rule];
			},
		};
	}, { overlay: true, overlayOptions: { width: 66, margin: 1 } });
}
