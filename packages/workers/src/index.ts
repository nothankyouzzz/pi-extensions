import { validate } from "./rpc.ts";
import { isBusy, type PoolOptions, type WaitOptions, type WorkerInfo, type WorkerOptions } from "./types.ts";
import { Worker } from "./worker.ts";
import type { TranscriptView } from "./transcript.ts";

export { callHost } from "./ipc.ts";
export type { PoolOptions, WaitOptions, WorkerInfo, WorkerOptions, WorkerState } from "./types.ts";

// A consumer's UI callback must not interrupt IPC dispatch or cleanup.
async function notify(listener: PoolOptions["onChange"], info: WorkerInfo) {
	try { await listener?.(info); } catch { /* observer only */ }
}

export class WorkerPool {
	private options: PoolOptions;
	private workers = new Map<string, Worker>();
	private waiters = new Set<() => void>();
	private closed = false;

	constructor(options: PoolOptions) {
		this.options = options;
	}

	async start(options: WorkerOptions, task: string): Promise<void> {
		if (this.closed) throw new Error("Worker pool closed");
		validate(options);
		const { id } = options;
		if (this.workers.has(id)) throw new Error(`Worker already exists: ${id}`);
		const worker = new Worker(this.options, options, (info, settled) => {
			if (!isBusy(info.state)) {
				for (const check of this.waiters) check();
			}
			const result = settled ? worker.snapshot() : undefined;
			if (this.options.onChange) void notify(this.options.onChange, info);
			if (result && this.options.onSettled && !this.closed && !worker.isKilled) {
				void notify(this.options.onSettled, result);
			}
		});
		this.workers.set(id, worker);
		return worker.send(task);
	}

	private require(id: string) {
		const worker = this.workers.get(id);
		if (!worker) throw new Error(`Unknown worker: ${id}`);
		return worker;
	}

	async send(id: string, text: string, delivery: "steer" | "followUp" = "followUp"): Promise<void> {
		return this.require(id).send(text, delivery);
	}

	async setModel(id: string, model: string): Promise<void> {
		return this.require(id).setModel(model);
	}

	transcript(id: string): TranscriptView | undefined {
		return this.workers.get(id)?.transcript;
	}

	get(id: string): WorkerInfo | undefined {
		return this.workers.get(id)?.snapshot();
	}

	list(): WorkerInfo[] {
		return Array.from(this.workers.values(), worker => worker.snapshot());
	}

	async wait(ids: string[], { mode = "all", timeoutMs, signal }: WaitOptions = {}): Promise<WorkerInfo[]> {
		signal?.throwIfAborted();
		// Capture identities, not just IDs: a killed worker can be replaced.
		const workers = ids.map(id => this.require(id));
		const snapshot = () => workers.map(worker => worker.snapshot());
		if (timeoutMs === 0) return snapshot();
		return new Promise((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			const cleanup = () => {
				clearTimeout(timer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", abort);
			};
			const abort = () => { cleanup(); reject(signal!.reason); };
			const check = () => {
				const current = snapshot();
				const done = (info: WorkerInfo) => !isBusy(info.state);
				if (!current.length || (mode === "any" ? current.some(done) : current.every(done))) {
					cleanup();
					resolve(current);
				}
			};
			this.waiters.add(check);
			signal?.addEventListener("abort", abort, { once: true });
			if (timeoutMs !== undefined) timer = setTimeout(() => { cleanup(); resolve(snapshot()); }, timeoutMs);
			check();
		});
	}

	async kill(id: string): Promise<void> {
		const worker = this.workers.get(id);
		if (!worker) return;
		await worker.kill();
		if (this.workers.get(id) === worker) this.workers.delete(id);
	}

	async close(): Promise<void> {
		this.closed = true;
		await Promise.all(Array.from(this.workers.keys(), id => this.kill(id)));
	}
}
