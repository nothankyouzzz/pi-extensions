import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { failed, modelKey, type Turn } from "./collector.ts";
import { duration, speed, tokens } from "./format.ts";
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

function cell(value: string, width: number, left = false): string {
	const clipped = truncateToWidth(value, width, "…");
	const space = " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	return left ? clipped + space : space + clipped;
}

function bar(value: number, max: number): string {
	const eighths = Math.round(64 * (value / max));
	const full = Math.floor(eighths / 8);
	return ("█".repeat(full) + " ▏▎▍▌▋▊▉"[eighths % 8]).slice(0, 8).padEnd(8);
}

const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const color = (rate: number) => rate >= 150 ? "success" : rate >= 50 ? "accent" : "warning";

function summaryRows(turns: readonly Turn[], theme: Theme, width: number): string[] {
	const groups = summarize(turns);
	const max = Math.max(150, ...groups.map(g => g.decode));
	const lines = [theme.bold(theme.fg("toolTitle", "Per-Model Summary · P50 / Avg"))];
	if (!groups.length) return [...lines, theme.fg("dim", "No successful requests.")];

	const wide = width >= 76;
	const nameWidth = width - 60;
	if (wide) {
		lines.push(theme.fg("dim", [cell("Provider/model", nameWidth, true), cell("N", 3), cell("TTFT p50", 9),
			cell("Decode TPS", 13), cell("E2E TPS", 7), cell("Out Tok", 8), cell("Speed", 8)].join("  ")));
	}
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
		lines.push([
			cell(name, nameWidth, true), cell(String(g.count), 3), theme.fg(latency, cell(ttft, 9)),
			theme.fg(color(g.decode), cell(rate, 13)), cell(e2e, 7), cell(out, 8),
			theme.fg(color(g.decode), bar(g.decode, max)),
		].join("  "));
	}
	return lines;
}

function recentRows(turns: readonly Turn[], theme: Theme, width: number, details: boolean): string[] {
	const lines = [theme.bold(theme.fg("toolTitle", "Recent Requests · newest first"))];
	const wide = width >= 98;
	const nameWidth = width - 82;
	if (wide) {
		lines.push(theme.fg("dim", [cell("Time", 8, true), cell("Provider/model", nameWidth, true),
			cell("Effort", 6), cell("Headers", 7), cell("TTFT", 7), cell("TTFA", 7), cell("Decode", 11),
			cell("E2E", 7), cell("Out(think)", 13), cell("Total", 7)].join(" ")));
	}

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
			lines.push([
				theme.fg("dim", time), cell(name, nameWidth, true), cell(effort, 6), cell(headers, 7),
				cell(ttft, 7), cell(ttfa, 7), theme.fg(rateColor, cell(rate, 11)),
				cell(e2e, 7), cell(out, 13), cell(total, 7),
			].join(" "));
		} else {
			lines.push(`${time} ${name} · ${effort}`, ...wrapTextWithAnsi(
				`TTFT ${ttft} · TTFA ${ttfa} · Decode ${theme.fg(rateColor, rate)} · E2E ${e2e} · Out ${out} · Headers ${headers} · Total ${total}`, width));
		}
		if (details) {
			const split = `Input ${t.inputTokens} · Cache read ${t.cacheReadTokens} / write ${t.cacheWriteTokens} · Cost $${t.costUsd.toFixed(4)}`;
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
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let offset = 0;
		let page = 1;
		let details = false;
		let cached: { turns: readonly Turn[]; width: number; rows: string[] } | undefined;

		return {
			invalidate() { cached = undefined; },
			handleInput(data: string) {
				if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm") || matchesKey(data, "q")) {
					done();
					return;
				}
				if (keys.matches(data, "tui.select.up") || matchesKey(data, "k")) offset--;
				else if (keys.matches(data, "tui.select.down") || matchesKey(data, "j")) offset++;
				else if (matchesKey(data, "pageUp")) offset -= page;
				else if (matchesKey(data, "pageDown")) offset += page;
				else if (matchesKey(data, "c")) {
					clear();
					offset = 0;
				} else if (matchesKey(data, "d")) {
					details = !details;
					cached = undefined;
				} else return;
				tui.requestRender();
			},
			render(width: number) {
				if (width <= 0) return [];
				const height = Math.max(1, tui.terminal.rows - 2);
				const framed = width >= 8 && height >= 4;
				const inner = framed ? width - 4 : width;
				const { turns } = history;
				if (!cached || cached.width !== width || cached.turns !== turns) {
					const layout = Math.max(16, inner);
					const rows = turns.length ? [
						...summaryRows(turns, theme, layout),
						theme.fg("border", "─".repeat(inner)),
						...recentRows(turns, theme, layout, details),
					] : [prefs.enabled ? "No assistant requests recorded yet." : "Collection off. Use /metrics on to start."];
					cached = { width, turns, rows };
				}
				const { rows } = cached;
				page = Math.min(22, framed ? height - 3 : height);
				offset = Math.max(0, Math.min(offset, rows.length - page));
				const body = rows.slice(offset, offset + page);
				if (!framed) return body.map(line => truncateToWidth(line, width));

				const border = (s: string) => theme.fg("border", s);
				const row = (s: string) => border("│ ") + cell(s, inner, true) + border(" │");
				const state = `metrics ${prefs.enabled ? "on" : "off"} · persist ${prefs.persist ? "on" : "off"}`;
				const count = `${turns.length} turn${turns.length === 1 ? "" : "s"}`;
				const title = truncateToWidth(` Model Speed & Latency · ${count} · ${state} `, inner + 2);
				const position = rows.length > page ? `${offset + 1}-${offset + body.length}/${rows.length} · ` : "";
				return [
					border("╭") + theme.bold(theme.fg("accent", title)) + border("─".repeat(inner + 2 - visibleWidth(title)) + "╮"),
					...body.map(row),
					row(theme.fg("dim", position + "q/Esc/Enter close · ↑/↓ j/k scroll · PgUp/PgDn · c clear view · d token details")),
					border("╰" + "─".repeat(inner + 2) + "╯"),
				];
			},
		};
	}, { overlay: true, overlayOptions: { anchor: "center", width: 116, margin: 1 } });
}
