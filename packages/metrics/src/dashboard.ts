import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cell, pair, relativeBar, showReport, plainLine as plain, table } from "@nothankyouzzz/pi-kit/extension";
import { duration, money, tokens } from "@nothankyouzzz/pi-kit/format";
import { failed, modelKey, type ModelIdentity, type Turn } from "./collector.ts";
import { speed } from "./format.ts";
import type { History } from "./history.ts";

function median(values: number[]): number {
	if (!values.length) return 0;
	values.sort((a, b) => a - b);
	const middle = Math.floor(values.length / 2);
	return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export function percentile(values: readonly number[], p: number): number | undefined {
	if (!values.length) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const position = (sorted.length - 1) * p;
	const lower = Math.floor(position);
	const upper = Math.ceil(position);
	return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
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

export function summarizeReliability(turns: readonly Turn[]) {
	const groups = new Map<string, Turn[]>();
	for (const turn of turns) {
		const key = modelKey(turn);
		const group = groups.get(key);
		if (group) group.push(turn);
		else groups.set(key, [turn]);
	}
	return [...groups.values()].map(group => {
		const { provider, model } = group[0];
		const errors = group.filter(failed).length;
		const successful = group.filter(turn => !failed(turn));
		const ttft = successful.map(t => t.ttftMs).filter((v): v is number => v !== undefined && v > 0);
		const total = successful.map(t => t.totalMs).filter(v => v > 0);
		return {
			provider, model,
			samples: group.length,
			failed: errors,
			errorRate: group.length ? errors / group.length : 0,
			ttftP50: percentile(ttft, 0.5),
			ttftP95: percentile(ttft, 0.95),
			totalP50: percentile(total, 0.5),
			totalP95: percentile(total, 0.95),
		};
	});
}

// The model or section label matters more than a timestamp or a hint.
const withHint = (left: string, right: string, width: number) => pair(left, right, width, 8);

// Both tables must qualify a model if more than one provider served it.
function ambiguousModels(turns: readonly Turn[]) {
	const providers = new Map<string, string>();
	const ambiguous = new Set<string>();
	for (const { provider, model } of turns) {
		if (providers.has(model) && providers.get(model) !== provider) ambiguous.add(model);
		providers.set(model, provider);
	}
	return ambiguous;
}

const modelName = (t: ModelIdentity) => plain(t.provider + "/" + t.model);
const time = (t: Turn) => new Date(t.timestamp).toTimeString().slice(0, 8);
const errorName = (t: Turn) => t.httpStatus && t.httpStatus >= 400 ? "HTTP " + t.httpStatus : "Error";
const rateText = (t: Turn) => t.decodeTps > 0 ? (t.outputEstimated ? "~" : "") + speed(t.decodeTps) : "—";

function sparkline(values: (number | undefined)[]) {
	const steps = "▁▂▃▄▅▆▇█";
	const max = Math.max(0, ...values.map(value => value ?? 0));
	return values.map(value => value && max ? steps[Math.round((steps.length - 1) * value / max)] : "·").join("");
}

function trends(turns: readonly Turn[], theme: Theme, width: number) {
	const latest = turns.at(-1)!;
	const name = modelName(latest);
	const display = width < visibleWidth(name) + 28 ? plain(latest.model) : name;
	const title = theme.fg("muted", "Latest   ") + theme.bold(display) + theme.fg("muted", " · " + plain(latest.effort));
	const half = Math.floor((width - 4) / 2);
	const n = Math.min(24, Math.max(1, half - 23));
	const series = turns.filter(t => t.provider === latest.provider && t.model === latest.model).slice(-n);
	const charts = width >= 62 && series.length >= 3;
	const history = charts ? `Last ${series.length} → newest` : time(latest);
	const lines = [withHint(title, theme.fg("muted", history), width)];
	if (failed(latest)) {
		lines.push(theme.fg("error", "Latest request · " + errorName(latest)) + theme.fg("muted", "  " + duration(latest.totalMs)));
	} else {
		const latency = theme.fg("mdLink", theme.bold(duration(latest.ttftMs)));
		const decode = theme.fg("success", theme.bold(rateText(latest) + (latest.decodeTps > 0 ? " t/s" : "")));
		const left = theme.fg("muted", "First token  ") + latency;
		const right = theme.fg("muted", "Decode  ") + decode;
		if (charts) {
			const waits = sparkline(series.map(t => failed(t) ? undefined : t.ttftMs));
			const rates = sparkline(series.map(t => failed(t) ? undefined : t.decodeTps));
			lines.push(withHint(left, theme.fg("mdLink", waits), half) + "    " + withHint(right, theme.fg("success", rates), width - half - 4));
		} else if (width >= 48) {
			lines.push(cell(left, half + 4) + right);
		} else lines.push(left, right);
	}
	return lines;
}

function summaryRows(turns: readonly Turn[], theme: Theme, width: number, ambiguous: Set<string>) {
	const groups = summarize(turns);
	const max = Math.max(0, ...groups.map(g => g.decode));
	const lines = [withHint(theme.bold(theme.fg("accent", "Per-Model Summary")),
		theme.fg("muted", width >= 65 ? "P50 latency and speed · rates in t/s" : ""), width)];
	if (!groups.length) return { lines: [...lines, theme.fg("dim", "No successful requests.")], wide: false };

	const rail = width >= 96 && groups.length > 1 ? Math.min(16, width - 83) : 0;
	const sizes = ["fill" as const, 5, 8, 8, 7, 7, width < 83 ? 7 : 8];
	const { row, available } = table(width, rail ? [...sizes, rail] : sizes, width >= 83 ? "  " : " ");
	const wide = available >= 19;
	if (wide) lines.push(theme.fg("muted", row("Provider / model", "Calls", "TTFT", "Decode", "Avg dec", "E2E", "Output", "Rel. speed")));
	for (const g of groups) {
		const name = modelName(g);
		const ttft = duration(g.ttft || undefined);
		const decode = speed(g.decode), avg = speed(g.average), e2e = speed(g.e2e), output = tokens(g.output);
		if (!wide) {
			lines.push(withHint(name, theme.fg("dim", g.count + (g.count === 1 ? " call" : " calls")), width),
				...wrapTextWithAnsi(`TTFT ${theme.fg("mdLink", ttft)} · Decode ${theme.fg("success", decode)} t/s`, width),
				...wrapTextWithAnsi(theme.fg("muted", `Avg ${avg} · E2E ${e2e} · Out ${output}`), width));
		} else {
			// Keep the model ID when both it and its provider won't fit.
			const id = !ambiguous.has(g.model) && visibleWidth(name) > available ? plain(g.model) : name;
			lines.push(row(id, String(g.count), theme.fg("mdLink", ttft), theme.fg("success", decode),
				theme.fg("muted", avg), e2e, output, relativeBar(theme, "success", g.decode, max, rail)));
		}
	}
	return { lines, wide };
}

function reliabilityRows(turns: readonly Turn[], theme: Theme, width: number) {
	const groups = summarizeReliability(turns);
	const lines = [withHint(theme.bold(theme.fg("accent", "Model Reliability")),
		theme.fg("muted", "All requests · latency on successes · P95 tail"), width)];
	if (!groups.length) return { lines: [...lines, theme.fg("dim", "No requests.")], wide: false };

	const gap = width >= 90 ? "  " : " ";
	const { row, available } = table(width, ["fill" as const, 7, 12, 6, 16, 16], gap);
	const wide = available >= 13;
	if (wide) {
		lines.push(theme.fg("muted", row("Provider / model", "Samples", "Failed/Total", "Error", "TTFT P50/P95", "Total P50/P95")));
	}
	for (const g of groups) {
		const name = modelName(g);
		const rate = (g.errorRate * 100).toFixed(1) + "%";
		const failed = `${g.failed}/${g.samples}`;
		const ttft = `${duration(g.ttftP50)}/${duration(g.ttftP95)}`;
		const total = `${duration(g.totalP50)}/${duration(g.totalP95)}`;
		const errorTone = g.failed ? "error" : "muted";
		if (!wide) {
			lines.push(
				withHint(name, theme.fg("dim", `${g.samples} ${g.samples === 1 ? "sample" : "samples"}`), width),
				...wrapTextWithAnsi(
					`Failed ${failed} · Error ${theme.fg(errorTone, rate)}`, width),
				...wrapTextWithAnsi(
					`TTFT P50/P95 ${theme.fg("mdLink", ttft)} · Total P50/P95 ${total}`, width),
			);
		} else {
			lines.push(row(name, String(g.samples), theme.fg(errorTone, failed), theme.fg(errorTone, rate),
				theme.fg("mdLink", ttft), total));
		}
	}
	return { lines, wide };
}

function recentRows(turns: readonly Turn[], theme: Theme, width: number, ambiguous: Set<string>, details: boolean) {
	const lines = [withHint(theme.bold(theme.fg("accent", "Recent Requests")), theme.fg("muted", "Newest first"), width)];
	const full = width >= 97;
	const anchors: number[] = [];
	const columns = full ? ["fill" as const, 7, 8, 8, 8, 9, 7, 13, 8] : ["fill" as const, 6, 8, 9, 8, 8];
	const { row, available } = table(width - 10, columns);
	const wide = available >= 14;
	if (wide) {
		const header = full ? row("Model", "Effort", "Headers", "TTFT", "TTFA", "Decode", "E2E", "Out (think)", "Total")
			: row("Model", "Effort", "TTFT", "Decode", "Output", "Total");
		lines.push(theme.fg("muted", "Time      " + header));
	}
	for (const t of turns.toReversed()) {
		anchors.push(lines.length);
		const error = failed(t);
		const ttft = duration(t.ttftMs), ttfa = duration(t.ttfaMs), headers = duration(t.headersMs);
		const decode = error ? errorName(t) : rateText(t);
		const e2e = error ? "—" : speed(t.e2eTps);
		const out = tokens(t.outputTokens);
		const split = t.reasoningTokens ? out + " (" + tokens(t.reasoningTokens) + ")" : out;
		const total = duration(t.totalMs);
		const clock = theme.fg("dim", time(t));
		const effort = theme.fg("muted", plain(t.effort || "—"));
		const name = ambiguous.has(t.model) ? modelName(t) : plain(t.model);
		const rate = theme.fg(error ? "error" : "success", decode);
		const first = theme.fg("mdLink", ttft);
		if (wide) {
			lines.push(clock + "  " + (full ? row(name, effort, headers, first, ttfa, rate, e2e, split, total)
				: row(name, effort, first, rate, out, total)));
		} else {
			lines.push(withHint(clock + "  " + name, effort, width), ...wrapTextWithAnsi(
				`TTFT ${first} · Decode ${rate}${!error && t.decodeTps > 0 ? " t/s" : ""} · Total ${total}`, width));
		}
		if (details) {
			const extra = full ? "" : `Headers ${headers} · TTFA ${ttfa} · E2E ${e2e} · Out (think) ${split}\n`;
			const sep = width >= 70 ? " · " : "\n";
			const text = `${modelName(t)}\n${extra}Input ${t.inputTokens} · Cache read ${t.cacheReadTokens} / write ${t.cacheWriteTokens}${sep}Cost ${money(t.costUsd, 4)}`;
			lines.push(...wrapTextWithAnsi(theme.fg("muted", text), Math.max(1, width - 2)).map(line => "  " + line));
		}
	}
	return { lines, wide, anchors };
}

export async function openDashboard(
	ctx: ExtensionCommandContext,
	history: History,
	prefs: { enabled: boolean; persist: boolean },
	clear: () => void,
): Promise<void> {
	let details = false;
	let reliability = false;
	await showReport(ctx, {
		width: 114, maxRows: 22,
		revision: () => history.turns,
		title() {
			const n = history.turns.length;
			const state = !prefs.enabled ? "Paused" : prefs.persist ? "Recording" : "Memory only";
			return `Performance · ${n} turn${n === 1 ? "" : "s"} · ${state}`;
		},
		rows(theme, width) {
			const { turns } = history;
			const pad = width >= 62 ? " " : "";
			const inner = Math.max(16, width - pad.length * 2);
			if (!turns.length) return [
				pad + theme.bold("No assistant requests recorded yet."),
				...wrapTextWithAnsi(theme.fg("muted", prefs.enabled ? "Send a prompt to measure latency and speed." : "Use /metrics on to start collecting."), inner).map(s => pad + s),
			];
			const rule = theme.fg("borderMuted", "─".repeat(inner));
			const rows = [...trends(turns, theme, inner), rule];
			const headers: { index: number; end: number }[] = [];
			const append = (section: { lines: string[]; wide: boolean }) => {
				if (section.wide) headers.push({ index: rows.length + 1, end: rows.length + section.lines.length });
				rows.push(...section.lines);
			};
			const ambiguous = ambiguousModels(turns);
			append(reliability ? reliabilityRows(turns, theme, inner) : summaryRows(turns, theme, inner, ambiguous));
			rows.push(rule);
			const recent = recentRows(turns, theme, inner, ambiguous, details);
			const anchors = recent.anchors.map(i => rows.length + i);
			append(recent);
			return { rows: rows.map(line => pad + line), headers, anchors };
		},
		actions: [
			{ key: "r", label: "reliability", run() { reliability = !reliability; } },
			{ key: "d", label: "details", run() { details = !details; } },
			{ key: "c", label: "clear view", run: clear },
		],
	});
}
