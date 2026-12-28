import type { QuotaPool, QuotaWindow } from "@nothankyouzzz/pi-contracts";

const MAX_POOLS = 32;
const MAX_WINDOWS = 8;

export function expires(pool: QuotaPool, window: QuotaWindow) {
	return Math.min(pool.updated + 15 * 60_000, window.reset ?? Infinity);
}

export interface CapturedQuota {
	readonly pool: QuotaPool;
	readonly prior?: QuotaPool;
}

type Reading = { pool: QuotaPool; order: number; prior?: QuotaPool };
type Account = { scope: string; readings: Map<string, Reading>; sequence: number };

function immutablePool(pool: QuotaPool): QuotaPool {
	const windows = pool.windows.slice(0, MAX_WINDOWS).map(window => Object.freeze({ ...window }));
	return Object.freeze({ ...pool, windows: Object.freeze(windows) });
}

function uniqueIndex(windows: readonly QuotaWindow[], minutes: number | undefined) {
	if (minutes === undefined) return -1;
	let found = -1;
	for (let i = 0; i < windows.length; i++) {
		if (windows[i].minutes !== minutes) continue;
		if (found >= 0) return -1;
		found = i;
	}
	return found;
}

// A response may report headers and a stream event under the same request.
// Merge windows only when both sides identify a duration uniquely; ambiguous
// or unknown slots are never guessed. Existing order and sibling windows stay.
function mergeWindows(existing: readonly QuotaWindow[], incoming: readonly QuotaWindow[]) {
	const result = existing.map(window => ({ ...window }));
	for (let i = 0; i < incoming.length; i++) {
		const window = incoming[i];
		// Only a uniquely defined duration can replace an existing slot or add
		// a new one. Unknown or duplicated durations are never guessed.
		if (uniqueIndex(incoming, window.minutes) === i) {
			const at = uniqueIndex(existing, window.minutes);
			if (at >= 0) result[at] = { ...window };
			else if (!existing.some(item => item.minutes === window.minutes)) result.push({ ...window });
		} else if (window.minutes !== undefined || !result.some(item => item.minutes === undefined)) {
			result.push({ ...window });
		}
	}
	return result;
}

function samePool(a: QuotaPool, b: QuotaPool) {
	if (a.id !== b.id || a.updated !== b.updated || a.windows.length !== b.windows.length) return false;
	return a.windows.every((window, index) => {
		const other = b.windows[index];
		return window.minutes === other.minutes && window.left === other.left && window.reset === other.reset;
	});
}

// A request owns a reference to its login, not just its name. Logging out and
// back in to the same account must not revive its outstanding callbacks.
export function quotaStore(changed: () => void) {
	let active: Account | undefined;

	function begin(scope: string) {
		if (active?.scope !== scope) {
			const hadReadings = active?.readings.size;
			active = { scope, readings: new Map(), sequence: 0 };
			if (hadReadings) changed();
		}
		const login = active;
		const order = ++login.sequence;
		return (pools: readonly QuotaPool[]) => {
			if (login !== active) return;
			let updated = false;
			for (const input of pools) {
				// Order by request per pool. Older requests can still fill missing pools.
				const existing = login.readings.get(input.id);
				if (existing && existing.order > order) continue;
				const sameRequest = existing?.order === order;
				const pool = immutablePool(sameRequest
					? { ...input, windows: mergeWindows(existing.pool.windows, input.windows), updated: Math.max(existing.pool.updated, input.updated) }
					: input);
				const prior = existing ? (sameRequest ? existing.prior : existing.pool) : undefined;
				login.readings.delete(pool.id);
				login.readings.set(pool.id, prior ? { pool, order, prior } : { pool, order });
				while (login.readings.size > MAX_POOLS) {
					const oldest = login.readings.keys().next().value;
					if (oldest === undefined) break;
					login.readings.delete(oldest);
				}
				updated = true;
			}
			if (updated) changed();
		};
	}

	return {
		begin,
		clear() {
			active = undefined;
			changed();
		},
		get(id: string) {
			return active?.readings.get(id)?.pool;
		},
		capture(pools: readonly QuotaPool[]): CapturedQuota[] {
			const account = active;
			return pools.map(pool => {
				const reading = account?.readings.get(pool.id);
				if (!reading || !samePool(reading.pool, pool)) return { pool };
				return reading.prior ? { pool, prior: structuredClone(reading.prior) } : { pool };
			});
		},
		snapshot() {
			return active ? Array.from(active.readings.values(), r => structuredClone(r.pool)) : [];
		},
	};
}

export type QuotaStore = ReturnType<typeof quotaStore>;
