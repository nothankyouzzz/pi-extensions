import { failed, type Progress, type Turn } from "./collector.ts";

export function duration(ms?: number): string {
	if (ms === undefined) return "-";
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	return `${Number((ms / 1_000).toFixed(ms < 10_000 ? 2 : 1))}s`;
}

export function speed(value: number): string {
	if (value <= 0) return "-";
	return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

export function tokens(count: number): string {
	if (count < 1_000) return String(Math.round(count));
	const unit = count < 1_000_000 ? 1_000 : 1_000_000;
	return (count / unit).toFixed(count < unit * 10 ? 1 : 0) + (unit === 1_000 ? "k" : "M");
}

interface Status {
	ttft?: string;
	tone?: "muted" | "warning" | "error";
	tps?: string;
}

export function liveStatus(p: Progress): Status {
	if (p.ttftMs === undefined) {
		return { ttft: `prefill ${duration(p.elapsedMs)}…`, tone: p.elapsedMs > 15_000 ? "warning" : "muted" };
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
