import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bindHost, inputRefused, speedReady } from "./ipc.ts";
import { type PoolOptions, type WorkerOptions, isThinkingLevel, record } from "./types.ts";

type JsonObject = Record<string, unknown>;

export function modelParts(model: string) {
	const separator = model.indexOf("/");
	if (separator < 1 || separator === model.length - 1 || /^[-@]|\s|\0/.test(model)) {
		throw new Error("Expected a provider/model ID");
	}
	return { provider: model.slice(0, separator), modelId: model.slice(separator + 1) };
}

export function validate(options: WorkerOptions) {
	if (!options.id.trim() || options.id.includes("\0")) throw new Error("Worker ID required");
	for (const path of [options.cwd, options.extension, options.sessionDir, options.fork, options.privateSession?.path]) {
		if (path !== undefined && (!isAbsolute(path) || path.includes("\0"))) throw new Error("Worker paths must be absolute");
	}
	if (options.privateSession && (options.fork || !options.confirmedFork || !options.privateSession.id ||
		dirname(options.privateSession.path) !== options.sessionDir)) throw new Error("Invalid private worker copy");
	if (options.confirmedFork && ((!options.fork && !options.privateSession) || !options.sessionDir || !options.model || !options.thinking)) {
		throw new Error("A confirmed session fork requires a snapshot, storage directory, model and thinking level");
	}
	if (options.speed !== undefined && !["standard", "fast", "ultrafast"].includes(options.speed)) throw new Error("Invalid worker speed");
	if (options.model !== undefined) modelParts(options.model);
	if (options.thinking !== undefined && !isThinkingLevel(options.thinking)) {
		throw new Error("Invalid thinking level");
	}
	if (options.tools.some(name => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name))) {
		throw new Error("Worker tools must be individual names, not patterns or modifiers");
	}
}

// Pi accepts either literal text or a file name. Always materialize text in a
// private file to avoid both accidental file resolution and disclosure via ps.
export function systemFile(system: string) {
	const dir = mkdtempSync(resolve(tmpdir(), "pi-worker-"));
	const path = join(dir, "system.md");
	const remove = () => rmSync(dir, { recursive: true, force: true });
	try {
		writeFileSync(path, system, { flag: "wx", mode: 0o600 });
		return { path, remove };
	} catch (error) {
		remove();
		throw error;
	}
}

function launch(pool: PoolOptions, options: WorkerOptions, system: string | undefined, session?: string) {
	const { id, kind, extension, cwd, tools, model, thinking, fork, sessionDir } = options;
	const args = [...(pool.args ?? []), "--mode", "rpc", "--extension", extension, "--no-approve"];
	if (!options.mcp) args.push("--no-mcp");
	if (tools.length) args.push("--tools", tools.join(","));
	else args.push("--no-tools");
	if (system) args.push("--append-system-prompt", system);
	if (model) args.push("--model", model);
	if (thinking) args.push("--thinking", thinking);
	if (sessionDir) args.push("--session-dir", sessionDir);
	if (session) args.push("--session", session);
	else if (fork) args.push("--fork", fork);
	const env: NodeJS.ProcessEnv = {
		...process.env, ...options.env, PI_AGENT_ROLE: "worker", PI_TEAM_KIND: kind, PI_TEAM_ID: id,
		PI_TEAM_TOOLS: tools.join(","), PI_WORKER_SPEED: options.speed,
	};
	for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "OSC7577_TOKEN"]) {
		delete env[key];
	}
	return spawn(pool.command ?? "pi", args, { cwd, env, stdio: ["pipe", "pipe", "ignore", "ipc"], windowsHide: true });
}

interface Request {
	type: string;
	refused?: boolean;
	finish(error?: Error, data?: JsonObject): void;
}

/** A single Pi process. Neither a response nor an IPC request is a session event. */
export class Rpc {
	readonly pid?: number;
	speedConfirmed = false;
	private child: ChildProcess;
	private unbind: () => void;
	private closed: Promise<void>;
	private pending = new Map<string, Request>();
	private nextId = 0;
	private writing = Promise.resolve();
	private done = false;
	private fail: (error: Error) => void;

	constructor(pool: PoolOptions, options: WorkerOptions, system: string | undefined, session: string | undefined,
		event: (item: JsonObject) => void, exit: (error?: Error) => void) {
		const child = launch(pool, options, system, session);
		this.child = child;
		this.pid = child.pid;
		this.unbind = bindHost(child, options.id, async (from, action, payload, signal) => {
			if (action === inputRefused && payload === "checkpoint-handoff") {
				// Worker.enqueue serializes prompt acceptance. Scope this signal to
				// that pending prompt; a later handled command must remain valid.
				const pending = [...this.pending.values()].find(r => r.type === "prompt");
				if (pending) pending.refused = true;
				return;
			}
			if (action !== speedReady) return pool.onRequest(from, action, payload, signal);
			this.speedConfirmed = !!options.speed && payload === options.speed;
		});
		this.fail = error => {
			if (this.done) return;
			void this.stop(error);
			exit(error);
		};
		child.stdin!.on("error", () => this.fail(new Error("Worker input failed")));
		child.stdout!.on("error", () => this.fail(new Error("Worker output failed")));
		this.closed = new Promise(resolve => {
			let drain: NodeJS.Timeout | undefined;
			const complete = (code: number | null, signal: NodeJS.Signals | null) => {
				clearTimeout(drain);
				resolve();
				if (this.done) return;
				const error = code === 0 ? undefined : new Error(`Worker exited (${signal ?? code})`);
				this.finish(error ?? new Error("Worker exited"));
				exit(error);
			};
			child.on("error", error => {
				this.fail(new Error(`Worker process error: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`));
				// Failed spawns have no process to emit 'exit'.
				if (!child.pid) resolve();
			});
			child.once("close", complete);
			// An explicit IPC disconnect can suppress 'close'. Also, a tool's
			// descendant might inherit the stdout pipe. Allow a short drain
			// only on unexpected exit, when we still need the final records.
			child.once("exit", (code, signal) => {
				this.unbind();
				const release = () => {
					child.stdin!.destroy();
					child.stdout!.destroy();
					if (child.connected) child.disconnect();
					complete(code, signal);
				};
				if (this.done) release();
				else drain = setTimeout(release, 100);
			});
		});

		// LF only. A JSON string can contain literal U+2028 and U+2029. Drop
		// oversized records through the next LF instead of buffering forever.
		let partial: string | undefined = "";
		child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
			const parts = chunk.split("\n");
			for (let i = 0; i < parts.length && !this.done; i++) {
				if (partial !== undefined) {
					partial = partial.length + parts[i].length > 16 * 1024 * 1024 ? undefined : partial + parts[i];
				}
				if (i === parts.length - 1) break;
				const line = partial;
				partial = "";
				if (!line) continue;
				let item: unknown;
				try { item = JSON.parse(line); } catch { continue; }
				if (!record(item)) continue;
				if (item.type === "response") this.response(item);
				else if (item.type === "extension_ui_request") this.dismiss(item);
				else event(item);
			}
		});
	}

	private response(item: JsonObject) {
		if (typeof item.id !== "string" || typeof item.success !== "boolean") return;
		const request = this.pending.get(item.id);
		if (!request || item.command !== request.type) return;
		// Child error strings and stderr can contain prompt or provider data.
		if (!item.success) request.finish(new Error(`Pi rejected ${request.type}`));
		else if (request.refused && record(item.data) && item.data.disposition === "handled") {
			request.finish(new Error("Worker cannot replay this Codex checkpoint. Use the original model or convert it in an interactive session."));
		} else request.finish(undefined, record(item.data) ? item.data : {});
	}

	private dismiss({ id, method }: JsonObject) {
		if (typeof id !== "string" || typeof method !== "string") return;
		if (["confirm", "select", "input", "editor"].includes(method)) {
			this.write({ type: "extension_ui_response", id, cancelled: true });
		}
	}

	// Wait for each write callback before handing another record to stdin.
	private write(item: JsonObject) {
		this.writing = this.writing.then(() => new Promise<void>((resolve, reject) => {
			if (this.done) return resolve();
			this.child.stdin!.write(JSON.stringify(item) + "\n", error => error ? reject(error) : resolve());
		})).catch(() => this.fail(new Error("Worker input failed")));
	}

	async request(type: string, fields: JsonObject = {}): Promise<JsonObject> {
		if (this.done) throw new Error("Worker disconnected");
		const id = String(++this.nextId);
		return new Promise((resolve, reject) => {
			// With no acknowledgement the session state (including a model
			// change) is unknown. Never reuse that connection after timeout.
			const timer = setTimeout(() => this.fail(new Error(`Pi ${type} timed out`)), 45_000);
			const finish = (error?: Error, data?: JsonObject) => {
				if (!this.pending.delete(id)) return;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(data ?? {});
			};
			this.pending.set(id, { type, finish });
			this.write({ type, id, ...fields });
		});
	}

	private finish(error: Error) {
		this.done = true;
		this.unbind();
		for (const request of this.pending.values()) request.finish(error);
	}

	stop(error = new Error("Worker stopped")) {
		if (!this.done) {
			this.finish(error);
			const child = this.child;
			child.stdin!.end();
			if (child.connected) child.disconnect();
			const term = setTimeout(() => child.kill("SIGTERM"), 750);
			const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
			void this.closed.then(() => { clearTimeout(term); clearTimeout(kill); });
		}
		return this.closed;
	}
}
