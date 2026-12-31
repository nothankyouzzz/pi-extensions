export type WorkerState = "starting" | "working" | "idle" | "stopped" | "failed";

export function isBusy(state: string) {
	return state === "starting" || state === "working";
}

export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export function isThinkingLevel(value: unknown): value is typeof thinkingLevels[number] {
	return thinkingLevels.some(level => level === value);
}

export interface WorkerInfo {
	id: string;
	state: WorkerState;
	cwd: string;
	model?: string;
	text: string;
	error?: string;
	events: readonly string[];
	sessionFile?: string;
	pid?: number;
}

export interface WorkerOptions {
	id: string;
	cwd: string;
	kind: "subagent" | "swarm";
	extension: string;
	system: string;
	tools: string[];
	model?: string;
	thinking?: string;
	/** Explicit per-process acceleration, never inherited from the coordinator. */
	speed?: "standard" | "fast" | "ultrafast";
	fork?: string;
	/** Fresh private copy produced by sessionForker, never the source file. */
	privateSession?: { path: string; id: string };
	/** Require the confirmed effort and private session directory on every connection. */
	confirmedFork?: boolean;
	sessionDir?: string;
	env?: Record<string, string>;
	mcp?: boolean;
}

export interface PoolOptions {
	/** Opt in only for interactive hosts. Not included in get(), list(), wait() or callbacks. */
	capturePreview?: boolean;
	onRequest: (from: string, action: string, payload: unknown, signal: AbortSignal) => Promise<unknown>;
	onChange?: (info: WorkerInfo) => void;
	/** Opt out of per-delta snapshots. Use get/list for drafts; onChange only carries committed text. */
	onContent?: (id: string) => void;
	onSettled?: (info: WorkerInfo) => void;
	command?: string;
	args?: string[];
}

export interface WaitOptions {
	mode?: "any" | "all";
	timeoutMs?: number;
	signal?: AbortSignal;
}

export function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
