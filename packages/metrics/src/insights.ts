import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cell, pair, relativeBar, showReport, plainLine as plain } from "@nothankyouzzz/pi-kit/extension";
import { duration, money, tokens } from "@nothankyouzzz/pi-kit/format";
import { failed, type Turn } from "./collector.ts";
import { percentile } from "./dashboard.ts";
import { ENTRY_TYPE, isTurn } from "./history.ts";

export const MAX_SESSIONS = 12;
export const MAX_SAVED_TURNS = 1000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface SavedInsights {
	turns: Turn[];
	sessions: number;
	available: number;
	truncated: boolean;
}

/** Read only our metadata entries from the bounded tail of a saved session file. */
export function readMetricsFile(path: string, limit = MAX_SAVED_TURNS): { turns: Turn[]; more: boolean } {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { turns: [], more: false };
		const start = Math.max(0, stat.size - MAX_FILE_BYTES), buffer = Buffer.alloc(stat.size - start);
		const read = readSync(fd, buffer, 0, buffer.length, start);
		let text = buffer.toString("utf8", 0, read);
		if (start) text = text.slice(text.indexOf("\n") + 1);
		const turns: Turn[] = [];
		let more = start > 0;
		for (const line of text.split("\n")) {
			if (!line.includes(ENTRY_TYPE)) continue;
			try {
				const entry = JSON.parse(line);
				if (entry?.type !== "custom" || entry.customType !== ENTRY_TYPE || !isTurn(entry.data)) continue;
				turns.push(entry.data);
				if (turns.length > limit) { turns.shift(); more = true; }
			} catch { /* A damaged line never hides the rest of the file. */ }
		}
		return { turns, more };
	} catch {
		return { turns: [], more: false }; // Missing or unreadable saved sessions are skipped.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Bounded, deduplicated scan; callers pass newest saved sessions first. */
export function loadSavedInsights(paths: readonly string[], limit = MAX_SAVED_TURNS): SavedInsights {
	const turns: Turn[] = [], seen = new Set<string>();
	let sessions = 0, truncated = false;
	for (const path of paths.slice(0, MAX_SESSIONS)) {
		sessions++;
		const file = readMetricsFile(path, limit);
		if (file.more) truncated = true;
		for (const turn of file.turns) {
			if (turns.length >= limit) return { turns, sessions, available: paths.length, truncated: true };
			const key = JSON.stringify(turn);
			if (!seen.has(key)) { seen.add(key); turns.push(turn); }
		}
	}
	return { turns, sessions, available: paths.length, truncated };
}

export function failureCause(turn: Turn): string {
	const status = turn.httpStatus;
	if (status && status >= 400) {
		const kind = status === 429 ? "rate limit"
			: status === 401 || status === 403 ? "auth"
			: status >= 500 ? "server" : "client";
		return `HTTP ${status} · ${kind}`;
	}
	return turn.stopReason === "error" ? "Provider error · no HTTP status" : `Stop reason ${turn.stopReason}`;
}

export function summarizeInsights(turns: readonly Turn[]) {
	let ok = 0, bad = 0, output = 0, okOutput = 0, reasoning = 0, input = 0, cacheRead = 0, cacheWrite = 0, cost = 0, estimated = 0;
	const ttft: number[] = [], total: number[] = [];
	const failures = new Map<string, { count: number; models: Map<string, number> }>();
	for (const turn of turns) {
		output += turn.outputTokens;
		reasoning += turn.reasoningTokens;
		input += turn.inputTokens;
		cacheRead += turn.cacheReadTokens;
		cacheWrite += turn.cacheWriteTokens;
		cost += turn.costUsd;
		if (turn.outputEstimated) estimated++;
		if (failed(turn)) {
			bad++;
			const cause = failureCause(turn);
			let pattern = failures.get(cause);
			if (!pattern) {
				pattern = { count: 0, models: new Map() };
				failures.set(cause, pattern);
			}
			pattern.count++;
			const name = `${turn.provider}/${turn.model}`;
			pattern.models.set(name, (pattern.models.get(name) ?? 0) + 1);
		} else {
			ok++;
			okOutput += turn.outputTokens;
			if (turn.ttftMs !== undefined && turn.ttftMs > 0) ttft.push(turn.ttftMs);
			if (turn.totalMs > 0) total.push(turn.totalMs);
		}
	}
	const prompt = input + cacheRead + cacheWrite;
	const failurePatterns = [...failures.entries()].map(([cause, pattern]) => ({
		cause,
		count: pattern.count,
		share: bad ? pattern.count / bad : 0,
		models: [...pattern.models.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([name]) => name),
	})).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause));
	const metric = (values: number[]) => ({
		values,
		p50: percentile(values, 0.5), p90: percentile(values, 0.9), p95: percentile(values, 0.95),
	});
	return {
		count: turns.length, ok, failed: bad, output, okOutput, reasoning, input, cacheRead, cacheWrite,
		cost, estimated, cacheHit: prompt ? cacheRead / prompt * 100 : undefined,
		failures: failurePatterns, ttft: metric(ttft), total: metric(total),
	};
}

type Summary = ReturnType<typeof summarizeInsights>;
type Scope = { scope: "branch" | "saved"; sessions?: number; availableSessions?: number; truncated?: boolean };
const percent = (value: number | undefined) => value === undefined ? "n/a" : value.toFixed(1) + "%";

function heading(theme: Theme, width: number, title: string, hint = ""): string {
	const text = theme.bold(theme.fg("accent", title));
	return hint ? pair(text, theme.fg("muted", hint), width, 8) : text;
}

function wrap(text: string, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(1, width));
}

function indent(text: string, width: number, pad = "  "): string[] {
	const space = width > pad.length + 1 ? pad : "";
	return wrap(text, Math.max(1, width - space.length)).map(line => space + line);
}

function field(theme: Theme, width: number, label: string, value: string): string[] {
	if (width < 28) return wrap(theme.fg("muted", label) + "  " + value, width);
	const indentWidth = 13;
	return wrap(value, Math.max(1, width - indentWidth))
		.map((line, i) => (i ? " ".repeat(indentWidth) : cell(theme.fg("muted", label), indentWidth - 1) + " ") + line);
}

const BOUNDS = { ttft: [500, 1_000, 2_000, 5_000, 15_000], total: [1_000, 3_000, 10_000, 30_000, 60_000] };

function bucketLabels(bounds: readonly number[]): string[] {
	return [`< ${duration(bounds[0])}`, ...bounds.slice(1).map((b, i) => `${duration(bounds[i])}–${duration(b)}`),
		`≥ ${duration(bounds.at(-1))}`];
}

function bucketCounts(values: readonly number[], bounds: readonly number[]): number[] {
	const counts = Array<number>(bounds.length + 1).fill(0);
	for (const value of values) {
		const index = bounds.findIndex(bound => value < bound);
		counts[index < 0 ? bounds.length : index]++;
	}
	return counts;
}

function latencyRows(theme: Theme, width: number, label: "TTFT" | "Total", metric: Summary["ttft"], ok: number): string[] {
	if (!metric.values.length) {
		const why = ok ? `no successful request recorded a ${label.toLowerCase()} timing` : "no successful requests";
		return wrap(theme.fg("muted", label) + "  " + theme.fg("warning", `unavailable — ${why}.`), width);
	}
	const stats = `P50 ${duration(metric.p50)} · P90 ${duration(metric.p90)} · P95 ${duration(metric.p95)} · n=${metric.values.length}/${ok} ok`;
	const lines = wrap(theme.bold(label) + "  " + theme.fg("muted", stats), width);
	const bounds = BOUNDS[label === "TTFT" ? "ttft" : "total"];
	const counts = bucketCounts(metric.values, bounds);
	const peak = Math.max(...counts);
	const barWidth = width >= 52 ? Math.min(16, width - 44) : 0;
	const labels = bucketLabels(bounds);
	for (let i = 0; i < labels.length; i++) {
		const count = counts[i];
		if (!count) continue; // Omit empty buckets so failures and usage stay above the fold.
		if (width < 32) {
			lines.push(...wrap(`  ${labels[i]}  ${count}`, width));
		} else {
			const bar = barWidth ? "  " + relativeBar(theme, label === "TTFT" ? "mdLink" : "success", count, peak, barWidth) : "";
			lines.push(pair(theme.fg("text", "  " + labels[i]), theme.fg("text", String(count)) + bar, width, 10));
		}
	}
	return lines;
}

function renderInsights(summary: Summary, scope: Scope, theme: Theme, width: number): string[] {
	const rule = theme.fg("borderMuted", "─".repeat(Math.max(1, width)));
	const lines: string[] = [];
	if (!summary.count) {
		const where = scope.scope === "branch" ? "on this branch" : "in saved project sessions";
		lines.push(theme.bold(`No recorded request history ${where}.`),
			...wrap(theme.fg("muted", "Metrics start in memory. Send a request, or use /metrics persist on to save future turns. Nothing was changed."), width));
	} else {
		lines.push(heading(theme, width, "Usage", "Recorded request metadata"),
			...field(theme, width, "Requests", `${summary.count} total · ${summary.ok} ok · ${summary.failed} failed`
				+ (summary.estimated ? ` · ${summary.estimated} estimated output` : "")),
			...field(theme, width, "Output", `${tokens(summary.output)} tokens`
				+ (summary.reasoning ? ` (${tokens(summary.reasoning)} reasoning included)` : "")
				+ (summary.ok ? ` · ${tokens(Math.round(summary.okOutput / summary.ok))} avg/ok` : "")),
			...field(theme, width, "Input", `${tokens(summary.input)} input · cache read ${tokens(summary.cacheRead)} / write ${tokens(summary.cacheWrite)} · cache hit ${percent(summary.cacheHit)}`),
			...field(theme, width, "Cost", `${money(summary.cost, 4)} reported`));

		lines.push(rule, heading(theme, width, "Latency distribution", summary.failed ? `Successful requests only · ${summary.failed} failed excluded` : "Successful requests only"),
			...latencyRows(theme, width, "TTFT", summary.ttft, summary.ok),
			...latencyRows(theme, width, "Total", summary.total, summary.ok));

		lines.push(rule, heading(theme, width, "Failure patterns", summary.failed ? `${summary.failed}/${summary.count} failed` : "HTTP 4xx/5xx or assistant error"));
		if (!summary.failed) {
			lines.push(...wrap(theme.fg("dim", "No failed requests recorded in this scope."), width));
		} else {
			for (const pattern of summary.failures) {
				const cause = plain(pattern.cause);
				const meta = `${pattern.count} failure${pattern.count === 1 ? "" : "s"} · ${(pattern.share * 100).toFixed(1)}% of failures`;
				if (width >= 56) lines.push(pair(theme.fg("error", cause), theme.fg("muted", meta), width, 14));
				else lines.push(...wrap(theme.fg("error", cause) + " · " + theme.fg("muted", meta), width));
				lines.push(...indent(theme.fg("muted", "Models: " + pattern.models.map(plain).join(", ")), width));
			}
		}
	}

	const sessions = scope.sessions ?? 0;
	const availableSessions = scope.availableSessions ?? sessions;
	const scopeText = scope.scope === "branch"
		? "Active branch · recorded metric entries only"
		: `Read-only saved sessions · ${availableSessions > sessions ? `latest ${sessions} (more available)` : sessions} scanned · metric entries only`
			+ (scope.truncated ? ` · capped scan (latest ${MAX_SAVED_TURNS} turns, ${MAX_FILE_BYTES / 1024 / 1024} MB per file)` : "");
	lines.push(rule, ...wrap(theme.fg("dim", `${scopeText} · local only · no transcript upload or model call.`), width));
	return lines;
}

export async function openInsights(ctx: ExtensionCommandContext, turns: readonly Turn[], scope: Scope): Promise<void> {
	const summary = summarizeInsights(turns);
	await showReport(ctx, {
		width: 104, maxRows: 22,
		title() {
			const base = scope.scope === "branch" ? "Active branch" : "Saved project sessions";
			return `Insights · ${base} · ${turns.length} turn${turns.length === 1 ? "" : "s"}${scope.truncated ? " · capped" : ""}`;
		},
		rows(theme, width) { return renderInsights(summary, scope, theme, width); },
	});
}
