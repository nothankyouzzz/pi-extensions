import { failed, type Progress, type Turn } from "./collector.ts";

import { duration, tokens } from "@nothankyouzzz/pi-kit/extension";

export function speed(value: number): string {
	if (value <= 0) return "-";
	return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

interface Status {
	ttft?: string;
	tone?: "muted" | "warning" | "error";
	tps?: string;
}

/** A 120 ms time constant absorbs transport bursts independently of the
 * display cadence. Never smooth timestamps, counts, or completed measurements. */
export function smoothRates(next: Progress, previous?: Progress): Progress {
	if (next.average === undefined || previous?.average === undefined) return next;
	const weight = -Math.expm1(-(next.elapsedMs - previous.elapsedMs) / 120);
	const blend = (from: number, to: number) => from + (to - from) * weight;
	return {
		...next,
		average: blend(previous.average, next.average),
		instant: previous.instant !== undefined && next.instant !== undefined
			? blend(previous.instant, next.instant) : next.instant,
	};
}

export function liveStatus(p: Progress): Status {
	if (p.ttftMs === undefined) {
		const elapsed = p.elapsedMs < 1000 ? duration(p.elapsedMs) : (p.elapsedMs / 1000).toFixed(2) + "s";
		return { ttft: `prefill ${elapsed}…`, tone: p.elapsedMs > 15_000 ? "warning" : "muted" };
	}
	const ttft = `ttft ${duration(p.ttftMs)}`;
	if (p.average === undefined) return { ttft, tps: `~${tokens(p.tokens!)} tok` };
	const instant = p.instant ? ` (${speed(p.instant)})` : "";
	return { ttft, tps: `~${speed(p.average)} t/s${instant}` };
}

export function finalStatus(turn?: Turn): Status {
	if (!turn) return {};
	if (failed(turn)) {
		const code = turn.httpStatus ? ` ${turn.httpStatus}` : "";
		return { ttft: `err${code} · ${duration(turn.totalMs)}`, tone: "error" };
	}
	const rate = turn.decodeTps || turn.e2eTps;
	return {
		ttft: turn.ttftMs === undefined ? undefined : `ttft ${duration(turn.ttftMs)}`,
		tps: rate > 0 ? `${turn.outputEstimated ? "~" : ""}${speed(rate)} t/s` : undefined,
	};
}
