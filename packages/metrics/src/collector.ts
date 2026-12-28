import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";

export interface ModelIdentity {
	provider: string;
	model: string;
}

// Keep the wire format readable by the original model-metrics-turn extension.
export interface Turn extends ModelIdentity {
	timestamp: number;
	effort: string;
	httpStatus?: number;
	headersMs?: number;
	ttftMs?: number;
	ttfaMs?: number;
	totalMs: number;
	decodeMs: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	costUsd: number;
	decodeTps: number;
	e2eTps: number;
	stopReason: string;
	estimatedUnits?: number;
	outputEstimated?: boolean;
}

export function modelKey({ provider, model }: ModelIdentity): string {
	// Either ID can itself contain a slash.
	return JSON.stringify([provider, model]);
}

export function failed(turn: Turn): boolean {
	return turn.stopReason === "error" || (turn.httpStatus ?? 0) >= 400;
}

const WINDOW_MS = 2_000;

function estimateUnits(text: string): number {
	const cjk = text.match(/[\u4e00-\u9fff\u3000-\u30ff\uff00-\uffef]/g)?.length ?? 0;
	return cjk * 0.75 + (text.length - cjk) * 0.26;
}

export interface Progress {
	elapsedMs: number;
	ttftMs?: number;
	tokens?: number;
	average?: number;
	instant?: number;
}

/** One provider request. Retain counts and relative times, never raw deltas. */
export class RequestMetrics {
	private readonly start: number;
	private readonly timestamp = Date.now();
	private readonly effort: string;
	private httpStatus?: number;
	private headersMs?: number;
	private ttftMs?: number;
	private ttfaMs?: number;
	private units = 0;
	private samples: { at: number; units: number }[] = [];
	identity: ModelIdentity;

	constructor(identity: ModelIdentity, effort: string, now = performance.now()) {
		this.identity = identity;
		this.effort = effort;
		this.start = now;
	}

	headers(status: number, now = performance.now()): void {
		this.httpStatus = status;
		this.headersMs = now - this.start;
	}

	update(event: AssistantMessageEvent, now = performance.now()): boolean {
		const { type } = event;
		if (type !== "toolcall_start" && type !== "thinking_delta" && type !== "text_delta" && type !== "toolcall_delta") {
			return false;
		}
		if (type !== "toolcall_start" && !event.delta) return false;

		if (this.ttftMs === undefined) {
			this.ttftMs = now - this.start;
			// A virtual model can route the request to another provider.
			if (event.partial?.provider && event.partial.model) {
				this.identity = { provider: event.partial.provider, model: event.partial.model };
			}
		}
		if (type !== "thinking_delta") this.ttfaMs ??= now - this.start;
		if (type !== "toolcall_start") {
			const units = estimateUnits(event.delta);
			this.units += units;
			this.samples.push({ at: now, units });
		}
		return true;
	}

	progress(scale: number, now = performance.now()): Progress {
		const elapsedMs = now - this.start;
		const { ttftMs } = this;
		if (ttftMs === undefined) return { elapsedMs };

		const tokens = Math.max(1, Math.round(this.units * scale));
		const decoding = elapsedMs - ttftMs;
		if (decoding < 150) return { elapsedMs, ttftMs, tokens };

		this.samples = this.samples.filter(s => now - s.at <= WINDOW_MS);
		const average = tokens * 1_000 / decoding;
		const first = this.samples[0];
		if (!first || decoding < 800) return { elapsedMs, ttftMs, average };

		const span = Math.max(250, Math.min(WINDOW_MS, now - first.at + 80));
		const units = this.samples.reduce((sum, s) => sum + s.units, 0);
		return { elapsedMs, ttftMs, average, instant: units * scale * 1_000 / span };
	}

	finish(message: AssistantMessage, scale: number, now = performance.now()): Turn {
		const { usage } = message;
		const totalMs = Math.max(1, now - this.start);
		const decodeMs = Math.max(0, totalMs - (this.ttftMs ?? 0));
		const reported = usage?.output ?? 0;
		const outputTokens = reported > 0 ? reported : Math.round(this.units * scale);
		return {
			timestamp: this.timestamp,
			provider: message.provider || this.identity.provider,
			model: message.model || this.identity.model,
			effort: message.thinkingLevel ?? this.effort,
			httpStatus: this.httpStatus,
			headersMs: this.headersMs,
			ttftMs: this.ttftMs,
			ttfaMs: this.ttfaMs,
			totalMs,
			decodeMs,
			inputTokens: usage?.input ?? 0,
			cacheReadTokens: usage?.cacheRead ?? 0,
			cacheWriteTokens: usage?.cacheWrite ?? 0,
			outputTokens,
			reasoningTokens: usage?.reasoning ?? 0,
			costUsd: usage?.cost?.total ?? 0,
			decodeTps: decodeMs >= 80 ? outputTokens * 1_000 / decodeMs : 0,
			e2eTps: outputTokens * 1_000 / totalMs,
			stopReason: message.stopReason,
			estimatedUnits: this.units || undefined,
			outputEstimated: reported > 0 ? undefined : true,
		};
	}
}
