import type { QuotaPool, QuotaWindow } from "@nothankyouzzz/pi-contracts";

export function expires(pool: QuotaPool, window: QuotaWindow) {
	return Math.min(pool.updated + 15 * 60_000, window.reset ?? Infinity);
}

type Reading = { pool: QuotaPool; order: number };
type Account = { scope: string; readings: Map<string, Reading>; sequence: number };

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
			for (const pool of pools) {
				// Order by request per pool. Older requests can still fill missing pools.
				const previous = login.readings.get(pool.id);
				if (previous && previous.order > order) continue;
				login.readings.set(pool.id, { pool, order });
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
		snapshot() {
			return active ? structuredClone(Array.from(active.readings.values(), r => r.pool)) : [];
		},
	};
}
