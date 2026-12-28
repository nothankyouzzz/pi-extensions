import { isAbsolute } from "node:path";
import { plain, Transcript } from "./transcript.ts";
import { modelParts, Rpc, systemFile } from "./rpc.ts";
import { type PoolOptions, type WorkerInfo, type WorkerOptions, record } from "./types.ts";

// One run may encompass many accepted prompts. Pi settles only after its
// follow-up queue, retries and continuations have all finished.
interface Run {
	pending: number;
	accepted: boolean;
	starts: number;
	settled: boolean;
	failure?: string;
}

const textLimit = 32_000;

export class Worker {
	readonly transcript?: Transcript;
	private options: WorkerOptions;
	private pool: PoolOptions;
	private publish: (info: WorkerInfo, settled: boolean) => void;
	private info: WorkerInfo;
	private rpc?: Rpc;
	private run?: Run;
	private commands = Promise.resolve();
	private retiring = Promise.resolve();
	private killed = false;

	constructor(pool: PoolOptions, options: WorkerOptions, publish: (info: WorkerInfo, settled: boolean) => void) {
		this.pool = pool;
		if (pool.capturePreview) this.transcript = new Transcript();
		this.options = { ...options, tools: [...options.tools], env: { ...options.env } };
		this.publish = publish;
		this.info = { id: options.id, cwd: options.cwd, model: options.model, state: "starting", text: "", events: [] };
	}

	get isKilled() {
		return this.killed;
	}

	snapshot(): WorkerInfo {
		return { ...this.info, events: [...this.info.events] };
	}

	private change(activity?: string, settled = false) {
		if (activity) this.info.events = [...this.info.events.slice(-15), activity];
		this.publish(this.snapshot(), settled);
	}

	private retire() {
		const rpc = this.rpc;
		this.rpc = undefined;
		this.info.pid = undefined;
		if (rpc) this.retiring = rpc.stop();
	}

	private end(error?: string) {
		const run = this.run;
		this.run = undefined;
		this.info.error = error;
		this.info.state = error ? "failed" : "idle";
		if (error) this.retire();
		this.change(this.info.state, run?.accepted);
	}

	private event(item: Record<string, unknown>) {
		const run = this.run;
		if (!run) return;
		const { type, message, assistantMessageEvent: delta, toolName } = item;
		switch (type) {
			case "agent_start":
				run.starts++;
				run.settled = false;
				this.change("Running");
				break;
			case "message_start":
				if (record(message) && message.role === "assistant") {
					this.info.text = "";
					if (this.transcript) this.transcript.streaming = true;
				}
				break;
			case "message_update":
				if (record(delta) && delta.type === "text_delta" && typeof delta.delta === "string") {
					this.info.text = (this.info.text + delta.delta).slice(-textLimit);
					this.change();
				}
				break;
			case "message_end":
				if (this.transcript && record(message) && message.role === "user") {
					this.transcript.message(message, "");
					this.change();
				}
				if (!record(message) || message.role !== "assistant" || !Array.isArray(message.content)) return;
				this.info.text = message.content.flatMap((block: unknown) =>
					record(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []
				).join("\n").slice(-textLimit);
				this.transcript?.message(message, this.info.text);
				run.failure = message.stopReason === "error" ? "Assistant request failed" :
					message.stopReason === "aborted" ? "Worker aborted" : undefined;
				this.change("Assistant message");
				break;
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end": {
				const name = typeof toolName === "string" && this.options.tools.includes(toolName) ? toolName.slice(0, 64) : "tool";
				this.transcript?.tool(item, name);
				if (type === "tool_execution_update") {
					if (this.transcript) this.change();
					break;
				}
				const action = type === "tool_execution_start" ? "Started" : item.isError === true ? "Failed" : "Finished";
				this.change(`${action} ${name}`);
				break;
			}
			case "compaction_start": this.change("Compacting"); break;
			case "auto_retry_start": this.change("Retrying"); break;
			case "agent_settled":
				run.settled = true;
				if (item.aborted === true) run.failure = "Worker aborted";
				if (!run.pending) this.end(run.failure);
		}
	}

	private async connect(run: Run) {
		await this.retiring;
		if (run !== this.run) throw new Error("Worker stopped");
		const file = this.options.system ? systemFile(this.options.system) : undefined;
		try {
			const rpc: Rpc = new Rpc(this.pool, this.options, file?.path, this.info.sessionFile,
				item => { if (rpc === this.rpc) this.event(item); },
				error => {
					if (rpc !== this.rpc) return;
					this.retire();
					if (this.run || error) this.end(error?.message ?? "Worker exited before settling");
					else {
						this.info.state = "stopped";
						this.change("Stopped");
					}
				});
			this.rpc = rpc;
			this.options.fork = undefined;
			this.info.pid = rpc.pid;
			this.change("Starting");
			const state = await rpc.request("get_state");
			if (rpc !== this.rpc) throw new Error("Worker stopped");
			const model = state.model;
			const selected = record(model) && typeof model.provider === "string" && typeof model.id === "string"
				? `${model.provider}/${model.id}` : undefined;
			if (this.options.model && this.options.model !== selected) throw new Error("Worker model did not match requested model");
			this.info.model = selected;
			if (this.transcript && typeof state.thinkingLevel === "string") this.transcript.thinking = plain(state.thinkingLevel, 24);
			if (typeof state.sessionFile === "string" && isAbsolute(state.sessionFile)) this.info.sessionFile = state.sessionFile;
			return rpc;
		} finally {
			file?.remove();
		}
	}

	// Serialize command acceptance, not execution: an active worker must be
	// able to receive a follow-up while still waiting on one of its tools.
	private enqueue(command: () => Promise<void>) {
		const result = this.commands.then(command);
		this.commands = result.catch(() => {});
		return result;
	}

	async send(text: string, streamingBehavior: "steer" | "followUp" = "followUp") {
		if (this.killed) throw new Error("Worker stopped");
		if (!this.run) {
			this.run = { pending: 0, accepted: false, starts: 0, settled: false };
			this.info.state = this.rpc ? "working" : "starting";
			this.info.error = undefined;
			this.info.text = "";
		}
		const run = this.run;
		run.pending++;
		const result = this.enqueue(async () => {
			if (run !== this.run) throw new Error("Worker stopped");
			try {
				const rpc = this.rpc ?? await this.connect(run);
				const { starts, accepted } = run;
				const alreadySettled = run.settled;
				run.settled = false;
				const data = await rpc.request("prompt", { message: `Worker instruction:\n${text}`, streamingBehavior });
				if (run !== this.run) throw new Error("Worker stopped");
				run.accepted = true;
				run.pending--;
				this.info.state = "working";
				// An old run can settle between submission and acceptance. A
				// 'started' reply in that case still needs its own settled event.
				if (data.disposition === "started" && accepted && run.starts === starts) run.settled = false;
				if (data.disposition === "handled" && (!accepted || alreadySettled)) run.settled = true;
				if (run.settled && !run.pending) this.end(run.failure);
				else this.change(data.disposition === "queued" ? "Queued" : "Accepted");
			} catch (error) {
				if (run === this.run) this.end(error instanceof Error ? error.message : "Worker failed");
				// A failed start must be safe to follow with workspace release.
				await this.retiring;
				throw error;
			}
		});
		this.change();
		return result;
	}

	async setModel(model: string) {
		const rpc = this.rpc;
		if (!rpc || this.info.state !== "idle") throw new Error("Worker must be idle");
		const fields = modelParts(model);
		return this.enqueue(async () => {
			const selected = await rpc.request("set_model", fields);
			if (rpc !== this.rpc) throw new Error("Worker stopped");
			if (selected.provider !== fields.provider || selected.id !== fields.modelId) {
				this.end("Worker model did not match requested model");
				throw new Error("Worker model did not match requested model");
			}
			this.info.model = this.options.model = model;
			if (this.transcript) this.transcript.thinking = undefined;
			this.change("Model changed");
		});
	}

	async kill() {
		if (!this.killed) {
			this.killed = true;
			this.run = undefined;
			this.retire();
			this.info.state = "stopped";
			this.change("Stopped");
		}
		await Promise.all([this.retiring, this.commands]);
	}
}
