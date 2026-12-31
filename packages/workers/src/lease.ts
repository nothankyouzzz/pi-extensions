import type { WorkerPool } from "./index.ts";
import type { SessionForker } from "./session.ts";
import type { WorkerOptions } from "./types.ts";
import type { openWorkspace, Workspace, WorkspaceMode } from "./workspace.ts";

export interface LaunchPlan extends Pick<WorkerOptions, "kind" | "extension" | "cwd" | "tools" | "model" | "thinking" | "speed" | "fork" | "mcp" | "env"> {
	model: string;
	workspace?: WorkspaceMode;
	session?: { prepare: SessionForker; ref: string; label: string; model?: string; thinking?: string; sharedTasks?: string[] };
}

type Pool = Pick<WorkerPool, "get" | "start" | "kill">;
type Target = Pick<LaunchPlan, "model" | "thinking" | "cwd">;

/** One owner for preparation, the live process and eventual workspace release.
 * Hosts decide batch rollback and delivery. Never release a checkout while a
 * process, late open or inheriting descendant can still use it. */
export class WorkerLease {
	private readonly id: string;
	private readonly pool: Pool;
	private readonly lifetime = new AbortController();
	private starting?: Promise<void>;
	private closing?: Promise<string | undefined>;
	workspace?: Workspace;
	sourceId?: string;
	preparing = false;

	constructor(pool: Pool, id: string) {
		this.pool = pool;
		this.id = id;
	}

	start(plan: LaunchPlan, open: typeof openWorkspace, build: (target: Target) => { system: string; prompt: string }) {
		if (this.starting || this.closing) throw new Error("Worker lease already used.");
		return this.starting = this.launch(plan, open, build);
	}

	private async launch(plan: LaunchPlan, open: typeof openWorkspace, build: (target: Target) => { system: string; prompt: string }) {
		const { session, workspace, ...options } = plan;
		const { signal } = this.lifetime;
		this.preparing = !!session;
		let saved: Awaited<ReturnType<SessionForker>> | undefined;
		try {
			if (session) {
				saved = await session.prepare({ kind: plan.kind, session: session.ref, label: session.label,
					model: session.model, thinking: session.thinking, tools: plan.tools, speed: plan.speed, sharedTasks: session.sharedTasks }, signal);
				signal.throwIfAborted();
			}
			this.workspace = await open(saved?.cwd ?? plan.cwd, saved ? "inherit" : workspace ?? "inherit", this.id);
			signal.throwIfAborted();
			saved?.check();
			this.sourceId = saved?.sourceId;
			const target = { cwd: this.workspace.cwd, model: saved?.model ?? plan.model, thinking: saved?.thinking ?? plan.thinking };
			const { system, prompt } = build(target);
			await this.pool.start({ ...options, ...target, id: this.id, system,
				fork: plan.fork, privateSession: saved?.copy, sessionDir: saved?.sessionDir, confirmedFork: !!saved }, prompt);
		} catch (error) {
			await saved?.remove();
			throw error;
		} finally {
			this.preparing = false;
		}
	}

	cancel() {
		this.lifetime.abort(new DOMException("Start cancelled (aborted).", "AbortError"));
	}

	close(descendants?: Promise<unknown>) {
		this.cancel();
		// An opener can synchronously trigger cancellation before start() has
		// stored the pending promise. Join it only after this call stack exits.
		return this.closing ??= Promise.resolve().then(() => this.release(descendants));
	}

	private async release(descendants?: Promise<unknown>) {
		const kill = this.pool.get(this.id) ? this.pool.kill(this.id) : undefined;
		await Promise.all([kill, descendants, this.starting?.catch(() => {})]);
		return this.workspace?.release();
	}
}
