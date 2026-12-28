import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { modelKey, type ModelIdentity, type Turn } from "./collector.ts";

export const ENTRY_TYPE = "model-metrics-turn";
const LIMIT = 200;

// /reload replaces the extension and its module graph, not the session manager.
// Pass only completed measurements (never callbacks, timers, messages or ctx)
// to the next instance. A removed extension must not keep the session alive.
type Manager = ExtensionContext["sessionManager"];
type Handoff = { id: string; samples: [string, Turn][] };
const slot = Symbol.for("@nothankyouzzz/pi-metrics/reload/v1");
const shared = globalThis as typeof globalThis & { [slot]?: WeakMap<Manager, Handoff> };
const handoffs = shared[slot] ??= new WeakMap<Manager, Handoff>();

export function isTurn(value: unknown): value is Turn {
	if (!value || typeof value !== "object") return false;
	const t = value as Partial<Turn>;
	const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
	return [t.provider, t.model, t.effort, t.stopReason].every(s => typeof s === "string")
		&& [t.timestamp, t.totalMs, t.decodeMs, t.inputTokens, t.cacheReadTokens, t.cacheWriteTokens,
			t.outputTokens, t.reasoningTokens, t.costUsd, t.decodeTps, t.e2eTps].every(nonnegative)
		&& [t.httpStatus, t.headersMs, t.ttftMs, t.ttfaMs, t.estimatedUnits].every(n => n === undefined || nonnegative(n))
		&& (t.outputEstimated === undefined || typeof t.outputEstimated === "boolean");
}

/** Rebuild both the dashboard and the estimator from the same branch. */
export class History {
	private readonly scales = new Map<string, number>();
	private readonly memory = new Map<string, Turn>();
	turns: readonly Turn[] = [];

	scale(identity: ModelIdentity): number {
		return this.scales.get(modelKey(identity)) ?? 1;
	}

	private calibrate(turn: Turn): void {
		const units = turn.estimatedUnits;
		if (turn.outputEstimated || !units || units < 15 || turn.outputTokens < 15) return;
		const ratio = turn.outputTokens / units;
		if (ratio < 0.3 || ratio > 3.5) return;
		const key = modelKey(turn);
		const previous = this.scales.get(key);
		this.scales.set(key, previous === undefined ? ratio : previous * 0.7 + ratio * 0.3);
	}

	add(turn: Turn): void {
		this.calibrate(turn);
		this.turns = [...this.turns.slice(1 - LIMIT), turn];
	}

	// Pi supplies the assistant entry ID at turn_end, after message_end.
	remember(messageEntryId: string, turn: Turn): void {
		this.memory.set(messageEntryId, turn);
		if (this.memory.size > LIMIT) this.memory.delete(this.memory.keys().next().value!);
	}

	prepareReload(manager: Manager): void {
		if (this.memory.size) handoffs.set(manager, { id: manager.getSessionId(), samples: [...this.memory] });
		else handoffs.delete(manager);
	}

	resumeReload(manager: Manager): void {
		const pending = handoffs.get(manager);
		handoffs.delete(manager);
		if (!pending || pending.id !== manager.getSessionId()) return;
		for (const [id, turn] of pending.samples) if (isTurn(turn)) this.remember(id, turn);
	}

	restore(branch: readonly SessionEntry[]): void {
		this.scales.clear();
		const turns: Turn[] = [];
		for (const entry of branch) {
			const turn = entry.type === "custom" && entry.customType === ENTRY_TYPE
				? entry.data
				: this.memory.get(entry.id);
			if (!isTurn(turn)) continue;
			this.calibrate(turn);
			turns.push(turn);
		}
		this.turns = turns.slice(-LIMIT);
	}

	clear(): void {
		this.turns = [];
		this.scales.clear();
		this.memory.clear();
	}
}
