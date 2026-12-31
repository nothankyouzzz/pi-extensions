import type { CapturedFile } from "@nothankyouzzz/pi-contracts";
import { realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	MAX_FILE_BYTES, MAX_HISTORY_BYTES, MAX_HISTORY_RECORDS, MAX_PENDING, RewindFileError,
	readTrackedFile, resolveTrackedPath, writeTempCopy, writeTrackedFile, type TrackedPath,
} from "./files.ts";

export type CaptureTool = "edit" | "write" | "workspace__edit";

export interface TrackedChange {
	request?: number;
	id: number;
	turn: number;
	tool: string;
	path: string;
	root: string;
	before: string | undefined;
	after: string;
	beforeLines: number;
	afterLines: number;
	bytes: number;
	lastSeq: number;
	identity: string;
}

interface Baseline extends TrackedPath {
	before?: string;
	identity?: string;
}

interface PendingCall {
	generation: number;
	turn: number;
	seq: number;
	tool: CaptureTool;
	baseline: Promise<Baseline | null>;
}

export interface CaptureHost {
	cwd: string;
	isProjectTrusted(): boolean;
}

function lineCount(text: string): number {
	return text.length === 0 ? 0 : text.split("\n").length;
}

function byteCount(before: string | undefined, after: string): number {
	return Buffer.byteLength(before ?? "", "utf8") + Buffer.byteLength(after, "utf8");
}

/** Session-local, memory-only history. It never persists checkpoints or reads user settings. */
export class CheckpointBook {
	private enabledFlag = false;
	private activeRootValue: string | undefined;
	private changes: TrackedChange[] = [];
	private nextId = 1;
	private sequence = 0;
	private turn = 0;
	private turnSequence = 0;
	private request = 0;
	private generationCounter = 0;
	private pendingCalls = new Map<string, PendingCall>();
	private baselines = new Map<string, Promise<Baseline | null>>();
	private activeRecords = new Map<string, TrackedChange>();

	get enabled(): boolean { return this.enabledFlag; }
	get activeRoot(): string | undefined { return this.activeRootValue; }
	get generation(): number { return this.generationCounter; }
	get size(): number { return this.changes.length; }

	async enable(cwd: string): Promise<void> {
		const generation = this.generation;
		const root = await realpath(cwd).catch(() => {
			throw new RewindFileError("workspace", "Workspace is not accessible.");
		});
		if (this.generation !== generation) return;
		if (this.activeRootValue && this.activeRootValue !== root) this.reset();
		this.activeRootValue = root;
		if (!this.enabledFlag) {
			this.enabledFlag = true;
			this.generationCounter++;
			this.clearPending();
		}
	}

	disable(): void {
		if (!this.enabledFlag) return;
		this.enabledFlag = false;
		this.generationCounter++;
		this.clearPending();
	}

	reset(): void {
		this.enabledFlag = false;
		this.activeRootValue = undefined;
		this.changes = [];
		this.nextId = 1;
		this.sequence = 0;
		this.turn = 0;
		this.turnSequence = 0;
		this.request = 0;
		this.generationCounter++;
		this.clearPending();
	}

	settle(): void {
		this.clearPending();
	}

	beginRequest() { this.request++; }

	/** A user request can span many turns. Empty follow-ups still let the
	 * user review the most recent request with captured edits. */
	review(scope: "request" | "session") {
		const all = this.list();
		return scope === "session" ? all : all.filter(c => c.request === all[0].request);
	}

	recordBatch(files: readonly CapturedFile[]) {
		if (!this.enabledFlag || !this.activeRootValue) return;
		for (const file of files) {
			if (file.root !== this.activeRootValue || file.before === file.after) continue;
			const baseline = { root: file.root, rel: file.path, abs: join(file.root, file.path), before: file.before };
			for (const old of this.changes) {
				if (old.root === file.root && old.path === file.path && old.identity === file.previousIdentity) old.identity = file.identity;
			}
			this.commit({ turn: this.turn, seq: ++this.sequence, tool: "workspace__edit" }, baseline, file.after, file.identity);
		}
	}

	beginTurn(_turnIndex: number): void {
		this.clearPending();
		this.turn = ++this.turnSequence;
	}

	endTurn(_turnIndex: number): void {
		this.clearPending();
	}

	private clearPending(): void {
		this.pendingCalls.clear();
		this.baselines.clear();
		this.activeRecords.clear();
	}

	/** Newest first. Copies are safe for UI and text reports. */
	list(): TrackedChange[] {
		return this.changes.slice().reverse().map(change => ({ ...change }));
	}

	get(id: number): TrackedChange | undefined {
		const change = this.find(id);
		return change ? { ...change } : undefined;
	}

	private find(id: number): TrackedChange | undefined {
		return this.changes.find(change => change.id === id);
	}

	private remove(id: number): void {
		const index = this.changes.findIndex(change => change.id === id);
		if (index >= 0) this.changes.splice(index, 1);
		for (const [key, value] of this.activeRecords) {
			if (value.id === id) this.activeRecords.delete(key);
		}
	}

	async toolCall(toolCallId: string, toolName: string, input: unknown, host: CaptureHost): Promise<void> {
		try {
			if (!this.enabledFlag || !this.activeRootValue) return;
			if (toolName !== "edit" && toolName !== "write") return;
			if (!host.isProjectTrusted()) return;
			const rawPath = input && typeof input === "object" && "path" in input ? (input as { path?: unknown }).path : undefined;
			if (typeof rawPath !== "string") return;
			const generation = this.generationCounter;
			const turn = this.turn;
			const seq = ++this.sequence;
			const baseline = this.resolveBaseline(rawPath, host, turn, generation);
			this.pendingCalls.set(toolCallId, { generation, turn, seq, tool: toolName, baseline });
			await baseline;
		} catch {
			// Capture failures never block the edit or write tool.
		}
	}

	private async resolveBaseline(rawPath: string, host: CaptureHost, turn: number, generation: number): Promise<Baseline | null> {
		try {
			if (!host.isProjectTrusted()) return null;
			const path = await resolveTrackedPath(host.cwd, rawPath);
			if (generation !== this.generationCounter || !this.enabledFlag || path.root !== this.activeRootValue) return null;
			const key = `${turn}\0${path.abs}`;
			const cached = this.baselines.get(key);
			if (cached) return cached;
			if (this.baselines.size >= MAX_PENDING) return null;
			const promise = (async (): Promise<Baseline | null> => {
				try {
					if (!host.isProjectTrusted()) return null;
					const read = await readTrackedFile(path, MAX_FILE_BYTES);
					if (generation !== this.generationCounter || !this.enabledFlag) return null;
					return read.exists ? { ...path, before: read.text, identity: read.identity } : path;
				} catch {
					return null;
				}
			})();
			this.baselines.set(key, promise);
			return promise;
		} catch {
			return null;
		}
	}

	async toolResult(toolCallId: string, isError: boolean, host: CaptureHost): Promise<TrackedChange | undefined> {
		const pending = this.pendingCalls.get(toolCallId);
		this.pendingCalls.delete(toolCallId);
		if (!pending || isError) return undefined;
		try {
			if (pending.generation !== this.generationCounter || !this.enabledFlag || !this.activeRootValue) return undefined;
			if (!host.isProjectTrusted()) return undefined;
			const baseline = await pending.baseline;
			if (!baseline) return undefined;
			if (pending.generation !== this.generationCounter || !this.enabledFlag) return undefined;
			if (baseline.root !== this.activeRootValue || !host.isProjectTrusted()) return undefined;
			const path: TrackedPath = { root: baseline.root, abs: baseline.abs, rel: baseline.rel };
			const current = await readTrackedFile(path, MAX_FILE_BYTES);
			if (!current.exists) return undefined;
			if (pending.generation !== this.generationCounter || !this.enabledFlag) return undefined;
			if (baseline.root !== this.activeRootValue || !host.isProjectTrusted()) return undefined;
			if (baseline.identity !== undefined && current.identity !== baseline.identity) return undefined;
			if (baseline.before === current.text) return undefined;
			return this.commit(pending, baseline, current.text, current.identity);
		} catch {
			return undefined;
		}
	}

	private commit(pending: Pick<PendingCall, "tool" | "turn" | "seq">, baseline: Baseline, after: string, identity: string): TrackedChange {
		const key = `${pending.turn}\0${baseline.abs}`;
		let change = this.activeRecords.get(key);
		if (change) {
			if (pending.seq < change.lastSeq) return change;
			change.after = after;
			change.afterLines = lineCount(after);
			change.bytes = byteCount(change.before, after);
			change.lastSeq = pending.seq;
			change.identity = identity;
			if (!change.tool.split("+").includes(pending.tool)) change.tool += `+${pending.tool}`;
		} else {
			change = {
				id: this.nextId++,
				request: this.request,
				turn: pending.turn,
				tool: pending.tool,
				path: baseline.rel,
				root: baseline.root,
				before: baseline.before,
				after,
				beforeLines: baseline.before === undefined ? 0 : lineCount(baseline.before),
				afterLines: lineCount(after),
				bytes: byteCount(baseline.before, after),
				lastSeq: pending.seq,
				identity,
			};
			this.changes.push(change);
			this.activeRecords.set(key, change);
		}
		this.trim(change);
		return change;
	}

	private trim(keep: TrackedChange): void {
		while (this.changes.length > MAX_HISTORY_RECORDS || this.totalBytes() > MAX_HISTORY_BYTES) {
			const victim = this.changes.find(change => change !== keep);
			if (!victim) break;
			this.remove(victim.id);
		}
	}

	private totalBytes(): number {
		return this.changes.reduce((total, change) => total + change.bytes, 0);
	}

	/** Restore one existing-file change only when the current text and identity still match the recorded result. */
	async restore(id: number, cwd: string, guard?: () => void): Promise<{ backup: string }> {
		guard?.();
		const change = this.find(id);
		if (!change) throw new RewindFileError("missing", "Checkpoint no longer exists.");
		if (change.before === undefined) {
			throw new RewindFileError("created", "This change created a file; rewind never deletes created files.");
		}
		if (!this.activeRootValue) throw new RewindFileError("workspace", "Workspace is not available.");
		let root: string;
		try {
			root = await realpath(cwd);
		} catch {
			throw new RewindFileError("workspace", "Workspace is not accessible.");
		}
		if (root !== change.root || root !== this.activeRootValue) {
			throw new RewindFileError("workspace", "Workspace changed; refusing to restore.");
		}
		const path = await resolveTrackedPath(cwd, change.path);
		if (path.root !== change.root || path.rel !== change.path) {
			throw new RewindFileError("workspace", "Workspace changed; refusing to restore.");
		}
		guard?.();
		const current = await readTrackedFile(path, MAX_FILE_BYTES);
		if (!current.exists) throw new RewindFileError("changed", "File no longer exists; refusing to restore.");
		if (current.text !== change.after) throw new RewindFileError("changed", "File changed since this edit; refusing to restore.");
		if (change.identity !== current.identity) {
			throw new RewindFileError("changed", "File identity changed since this edit; refusing to restore.");
		}
		guard?.();
		const backup = await writeTempCopy(current.text, "pi-rewind-backup-");
		let identity: string;
		try {
			guard?.();
			identity = await writeTrackedFile(path, change.before, current, guard);
		} catch (error) {
			await rm(dirname(backup), { recursive: true, force: true }).catch(() => {});
			throw error;
		}
		this.remove(change.id);
		for (const other of this.changes) {
			if (other.root === change.root && other.path === change.path && other.identity === current.identity) {
				other.identity = identity;
			}
		}
		return { backup };
	}

	/** Save the recorded pre-edit text to a private temporary file, without touching the workspace. */
	async exportChange(id: number): Promise<string> {
		const change = this.find(id);
		if (!change) throw new RewindFileError("missing", "Checkpoint no longer exists.");
		if (change.before === undefined) {
			throw new RewindFileError("created", "This change created a file; there is no earlier content to export.");
		}
		return writeTempCopy(change.before, "pi-rewind-export-");
	}
}
