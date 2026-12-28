import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { money } from "@nothankyouzzz/pi-kit/format";
import { meter, showReport } from "@nothankyouzzz/pi-kit/ui";
import { summarizeUsage } from "@nothankyouzzz/pi-kit/usage";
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
	const { input, output, sessionHitPercent, cost } = summarizeUsage(ctx.sessionManager.getEntries());
	const hit = sessionHitPercent === undefined ? "—" : sessionHitPercent.toFixed(1) + "%";
	return [
		`Input            ${input.toLocaleString("en-US")}   ·   ${hit} cached`,
		`Output           ${output.toLocaleString("en-US")}`,
		`Estimated cost   ${money(cost, 2)}`,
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
		lines.push(`${name.padEnd(6)}${meter(window.left / 100, 20)}  ${remaining(window.left)} left`);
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
	const rows: string[] = [];
	const pools = providerCapabilities(ctx.modelRegistry, model.provider)?.getUsage?.(model);
	if (pools?.length) {
		for (const limit of pools) rows.push(...describe(limit, now), "");
	} else if (source) {
		rows.push(source === "codex" ? "No quota reported yet · updates on responses" : "No Codex quota on this route", "");
	}
	rows.push("Session · all models", ...sessionStats(ctx));
	await showReport(ctx, {
		width: 66,
		title: () => heading,
		rows: theme => rows.map(s => s.startsWith("Session ·") ? theme.fg("accent", s) : s),
	});
}
