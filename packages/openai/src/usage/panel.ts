import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { money } from "@nothankyouzzz/pi-kit/format";
import { meter, showReport } from "@nothankyouzzz/pi-kit/ui";
import { summarizeUsage } from "@nothankyouzzz/pi-kit/usage";
import { providerCapabilities, type QuotaPool, type QuotaWindow } from "@nothankyouzzz/pi-contracts";
import { route } from "../routes.ts";
import { expires, type CapturedQuota, type QuotaStore } from "./store.ts";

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

function note(compact: boolean, full: string, short: string) {
	return "       " + (compact ? short : full);
}

// Compare only readings that can be the same window. A changed or elapsed
// reset, or a higher balance, is a boundary, not a negative usage movement.
export function movement(
	limit: QuotaPool,
	window: QuotaWindow,
	previous: { left: number; minutes?: number; reset?: number; updated: number } | undefined,
	now: number,
	width: number,
) {
	const compact = width < 44;
	if (!previous) return "       No previous reading in this window";
	if (limit.updated < previous.updated) return "       Previous reading is newer · no comparison";
	if (previous.minutes !== window.minutes) {
		return note(compact, "Window duration changed since previous reading · no comparison", "Window changed · no comparison");
	}
	if (previous.reset !== window.reset) {
		if (previous.reset === undefined || window.reset === undefined) {
			return note(compact, "Reset time changed since previous reading · no comparison", "Reset time changed · no comparison");
		}
		return note(compact, "New window since previous reading · no within-window comparison", "New window since previous reading");
	}
	if (previous.reset !== undefined && limit.updated >= previous.reset) {
		return note(compact, "New window since previous reading · no within-window comparison", "New window since previous reading");
	}
	if (window.left > previous.left) {
		return note(compact, "Reset/restart boundary since previous reading · no comparison", "Reset/restart boundary · no comparison");
	}
	const ago = `${elapsed(Math.max(0, now - previous.updated))} ago`;
	const delta = window.left - previous.left;
	if (Math.abs(delta) < 0.05) return `       No change since previous reading (${ago})`;
	const points = Math.round(Math.abs(delta) * 10) / 10;
	return compact
		? `       -${points} pts vs ${remaining(previous.left)} (${ago})`
		: `       Remaining -${points} pts vs previous reading ${remaining(previous.left)} (${ago})`;
}

type PriorMatch =
	| { state: "matched"; window: QuotaWindow; updated: number }
	| { state: "none" | "unknown" | "duplicate" };

// Quota windows have no stable slot id. Compare only a unique reported
// duration on both sides; duplicate or missing durations are not guessed.
function matchPrior(prior: QuotaPool | undefined, current: QuotaPool, window: QuotaWindow): PriorMatch {
	if (!prior) return { state: "none" };
	if (window.minutes === undefined) return { state: "unknown" };
	const currentMatches = current.windows.filter(item => item.minutes === window.minutes);
	if (currentMatches.length !== 1) return { state: "duplicate" };
	const matches = prior.windows.filter(item => item.minutes === window.minutes);
	if (!matches.length) return { state: "none" };
	if (matches.length > 1) return { state: "duplicate" };
	return { state: "matched", window: matches[0], updated: prior.updated };
}

function unavailable(state: "none" | "unknown" | "duplicate", width: number) {
	const compact = width < 44;
	if (state === "unknown") return note(compact, "Window duration not reported · no comparison", "Window duration unknown · no comparison");
	if (state === "duplicate") return note(compact, "Window duration repeats · no comparison", "Duplicate window duration · no comparison");
	return "       No previous reading in this window";
}

function describe(limit: QuotaPool, prior: QuotaPool | undefined, now: number, detail: boolean, trends: boolean, width: number) {
	const lines = [`${limit.id === "codex" ? "Codex" : limit.id}  ·  updated ${elapsed(now - limit.updated)} ago`];
	limit.windows.forEach(window => {
		const name = window.minutes ? duration(window.minutes) : "Limit";
		if (expires(limit, window) <= now) {
			lines.push(`${name}   stale · waiting for the next response`);
			return;
		}
		lines.push(`${name.padEnd(6)}${meter(window.left / 100, 20)}  ${remaining(window.left)} left`);
		if (window.reset) {
			const when = new Date(window.reset).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
			lines.push(`       Resets in ${elapsed(window.reset - now)} · ${when}`);
		} else if (detail) {
			lines.push("       Reset time not reported");
		}
		if (detail) {
			if (!trends) {
				lines.push("       Local trend unavailable");
				return;
			}
			const match = matchPrior(prior, limit, window);
			lines.push(match.state === "matched"
				? movement(limit, window, { ...match.window, updated: match.updated }, now, width)
				: unavailable(match.state, width));
		}
	});
	return lines;
}

export async function showUsage(ctx: ExtensionCommandContext, store?: QuotaStore, initialTrends = false) {
	const model = ctx.model;
	if (ctx.mode !== "tui" || !ctx.hasUI || !model) return;
	const source = route(model);
	let heading = model.provider;
	if (source === "codex") heading = "OpenAI Codex";
	if (source === "openai") heading = ctx.modelRegistry.isUsingOAuth(model) ? "OpenAI · ChatGPT plan" : "OpenAI · API key";
	const pools = providerCapabilities(ctx.modelRegistry, model.provider)?.getUsage?.(model);
	const trends = source === "codex" && !!store && !!pools?.length;
	// Bind each displayed pool to its prior reading now. Toggling trends must
	// never consult a newer login or a changed store after the dialog opened.
	const captured: CapturedQuota[] | undefined = pools
		? store && source === "codex" ? store.capture(pools) : pools.map(pool => ({ pool }))
		: undefined;
	let detail = trends && initialTrends;
	await showReport(ctx, {
		width: 66,
		title: () => detail ? `${heading} · trends` : heading,
		rows(theme, width) {
			const now = Date.now();
			const rows: string[] = [];
			if (captured?.length) {
				for (const entry of captured) rows.push(...describe(entry.pool, entry.prior, now, detail, trends, width), "");
			} else if (source) {
				rows.push(source === "codex" ? "No quota reported yet · updates on responses" : "No Codex quota on this route", "");
			}
			rows.push("Session · all models", ...sessionStats(ctx));
			return rows.map(s => s.startsWith("Session ·") ? theme.fg("accent", s) : s);
		},
		actions: trends ? [{ key: "t", label: "trends", run() { detail = !detail; } }] : [],
	});
}
