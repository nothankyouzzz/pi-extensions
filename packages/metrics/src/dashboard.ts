import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, money, tokens } from "@nothankyouzzz/pi-kit/format";
import { showReport, singleLine as plain, table } from "@nothankyouzzz/pi-kit/ui";
import { failed, modelKey, type Turn } from "./collector.ts";
import { speed } from "./format.ts";
import type { History } from "./history.ts";

function median(values: number[]): number {
	if (!values.length) return 0;
	values.sort((a, b) => a - b);
	const middle = Math.floor(values.length / 2);
	return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export function summarize(turns: readonly Turn[]) {
	const groups = new Map<string, Turn[]>();
	for (const turn of turns) {
		if (failed(turn)) continue;
		const key = modelKey(turn);
		const group = groups.get(key);
		if (group) group.push(turn);
		else groups.set(key, [turn]);
	}
	return [...groups.values()].map(group => {
		const { provider, model } = group[0];
		const decode = group.map(t => t.decodeTps).filter(v => v > 0);
		return {
			provider, model,
			count: group.length,
			ttft: median(group.map(t => t.ttftMs ?? 0).filter(v => v > 0)),
			decode: median(decode),
			average: decode.length ? decode.reduce((a, b) => a + b) / decode.length : 0,
			e2e: median(group.map(t => t.e2eTps).filter(v => v > 0)),
			output: group.reduce((sum, t) => sum + t.outputTokens, 0),
		};
	});
}

function bar(value: number, max: number): string {
	const eighths = Math.round(64 * (value / max));
	const full = Math.floor(eighths / 8);
	return ("█".repeat(full) + " ▏▎▍▌▋▊▉"[eighths % 8]).slice(0, 8).padEnd(8);
}

const color = (rate: number) => rate >= 150 ? "success" : rate >= 50 ? "accent" : "warning";

function summaryRows(turns: readonly Turn[], theme: Theme, width: number): string[] {
	const groups = summarize(turns);
	const max = Math.max(150, ...groups.map(g => g.decode));
	const lines = [theme.bold(theme.fg("toolTitle", "Per-Model Summary · P50 / Avg"))];
	if (!groups.length) return [...lines, theme.fg("dim", "No successful requests.")];

	const { row, available } = table(width, ["fill", 3, 9, 13, 7, 8, 8], "  ");
	const wide = available >= 16;
	if (wide) lines.push(theme.fg("dim", row("Provider/model", "N", "TTFT p50", "Decode TPS", "E2E TPS", "Out Tok", "Speed")));
	for (const g of groups) {
		const name = plain(`${g.provider}/${g.model}`);
		const ttft = duration(g.ttft || undefined);
		const rate = g.decode ? `${speed(g.decode)}/${speed(g.average)}` : "-";
		const e2e = speed(g.e2e);
		const out = tokens(g.output);
		if (!wide) {
			lines.push(name, ...wrapTextWithAnsi(
				`N ${g.count} · TTFT ${ttft} · Decode ${rate} · E2E ${e2e} · Out ${out}`, width));
			continue;
		}
		const latency = !g.ttft ? "dim" : g.ttft <= 3_000 ? "success" : g.ttft <= 10_000 ? "accent" : "warning";
		lines.push(row(name, String(g.count), theme.fg(latency, ttft), theme.fg(color(g.decode), rate), e2e, out,
			theme.fg(color(g.decode), bar(g.decode, max))));
	}
	return lines;
}

function recentRows(turns: readonly Turn[], theme: Theme, width: number, details: boolean): string[] {
	const lines = [theme.bold(theme.fg("toolTitle", "Recent Requests · newest first"))];
	const { row, available } = table(width - 9, ["fill", 6, 7, 7, 7, 11, 7, 13, 7]);
	const wide = available >= 16;
	if (wide) lines.push(theme.fg("dim", "Time     " + row("Provider/model", "Effort", "Headers", "TTFT", "TTFA", "Decode", "E2E", "Out(think)", "Total")));

	for (const t of turns.toReversed()) {
		const time = new Date(t.timestamp).toTimeString().slice(0, 8);
		const name = plain(`${t.provider}/${t.model}`);
		const effort = plain(t.effort || "-");
		const error = failed(t);
		const headers = duration(t.headersMs);
		const ttft = duration(t.ttftMs);
		const ttfa = duration(t.ttfaMs);
		const rate = error ? `ERR ${t.httpStatus ?? ""}`.trim()
			: t.decodeTps ? `${t.outputEstimated ? "~" : ""}${speed(t.decodeTps)} t/s` : "-";
		const rateColor = error ? "error" : color(t.decodeTps);
		const e2e = error ? "-" : speed(t.e2eTps);
		const out = tokens(t.outputTokens) + (t.reasoningTokens ? `(${tokens(t.reasoningTokens)})` : "");
		const total = duration(t.totalMs);
		if (wide) {
			lines.push(theme.fg("dim", time) + " " + row(name, effort, headers, ttft, ttfa, theme.fg(rateColor, rate), e2e, out, total));
		} else {
			lines.push(`${time} ${name} · ${effort}`, ...wrapTextWithAnsi(
				`TTFT ${ttft} · TTFA ${ttfa} · Decode ${theme.fg(rateColor, rate)} · E2E ${e2e} · Out ${out} · Headers ${headers} · Total ${total}`, width));
		}
		if (details) {
			const split = `Input ${t.inputTokens} · Cache read ${t.cacheReadTokens} / write ${t.cacheWriteTokens} · Cost ${money(t.costUsd, 4)}`;
			lines.push(...wrapTextWithAnsi(theme.fg("muted", split), width));
		}
	}
	return lines;
}

export async function openDashboard(
	ctx: ExtensionCommandContext,
	history: History,
	prefs: { enabled: boolean; persist: boolean },
	clear: () => void,
): Promise<void> {
	let details = false;
	await showReport(ctx, {
		width: 116, maxRows: 22,
		revision: () => history.turns,
		title() {
			const n = history.turns.length;
			const state = `metrics ${prefs.enabled ? "on" : "off"} · persist ${prefs.persist ? "on" : "off"}`;
			return `Model Speed & Latency · ${n} turn${n === 1 ? "" : "s"} · ${state}`;
		},
		rows(theme, width) {
			const { turns } = history;
			if (!turns.length) return [prefs.enabled ? "No assistant requests recorded yet." : "Collection off. Use /metrics on to start."];
			const layout = Math.max(16, width);
			return [
				...summaryRows(turns, theme, layout),
				theme.fg("border", "─".repeat(width)),
				...recentRows(turns, theme, layout, details),
			];
		},
		actions: [
			{ key: "c", label: "clear view", run: clear },
			{ key: "d", label: "token details", run() { details = !details; } },
		],
	});
}
