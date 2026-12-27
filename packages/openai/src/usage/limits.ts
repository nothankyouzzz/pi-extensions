import type { QuotaPool, QuotaWindow } from "@nothankyouzzz/pi-contracts";
import { record } from "../routes.ts";

function numeric(value: unknown) {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
	const n = Number(value);
	if (Number.isFinite(n)) return n;
}

function windowOf(percent: unknown, length: unknown, epoch: unknown): QuotaWindow | undefined {
	const used = numeric(percent);
	if (used === undefined || used < 0) return;
	const duration = numeric(length);
	const seconds = numeric(epoch);
	const minutes = duration && Number.isSafeInteger(duration) && duration > 0 ? duration : undefined;
	const reset = seconds && seconds > 0 && seconds < 1e11 ? seconds * 1000 : undefined;
	// A single-window plan may have a zero-filled sibling, not a second full allowance.
	if (used === 0 && !minutes && !reset) return;
	return { left: Math.max(0, 100 - used), minutes, reset };
}

function limit(id: string, parts: (QuotaWindow | undefined)[], updated: number): QuotaPool | undefined {
	const windows = parts.filter(w => w !== undefined);
	if (windows.length && /^[a-z0-9_-]{1,80}$/i.test(id)) {
		return { id: id.toLowerCase().replaceAll("-", "_"), windows, updated };
	}
}

// codex-rs/codex-api/src/rate_limits.rs: a response can carry several limit families.
export function fromHeaders(headers: Record<string, string>, now = Date.now()): QuotaPool[] {
	const fields = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
	const ids = new Set<string>();
	for (const key of fields.keys()) {
		const match = /^x-([a-z0-9_-]+)-(primary|secondary)-used-percent$/.exec(key);
		if (match) ids.add(match[1]);
	}
	const result: QuotaPool[] = [];
	for (const id of ids) {
		const snapshot = limit(id, ["primary", "secondary"].map(slot => {
			const prefix = `x-${id}-${slot}-`;
			return windowOf(fields.get(prefix + "used-percent"), fields.get(prefix + "window-minutes"), fields.get(prefix + "reset-at"));
		}), now);
		if (snapshot) result.push(snapshot);
	}
	return result;
}

export function fromEvent(event: unknown, now = Date.now()) {
	if (!record(event) || event.type !== "codex.rate_limits" || !record(event.rate_limits)) return;
	const id = event.metered_limit_name ?? event.limit_name ?? "codex";
	if (typeof id !== "string") return;
	return limit(id, [event.rate_limits.primary, event.rate_limits.secondary].map(w =>
		record(w) ? windowOf(w.used_percent, w.window_minutes, w.reset_at) : undefined), now);
}
