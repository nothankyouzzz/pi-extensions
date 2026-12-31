import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { PoolOptions, WorkerInfo, WorkerPool } from "@nothankyouzzz/pi-workers";
import { isBusy, previewUpdates, WorkerLease, workspaceBatch, type SessionForker } from "@nothankyouzzz/pi-workers/extension";
import type { openWorkspace } from "@nothankyouzzz/pi-workers/workspace";
import { Value } from "typebox/value";
import { loadout, type Profile } from "./profiles.ts";
import { define, invoke, manage, send, type Definition, type Invocation, type Management, type Message } from "./protocol.ts";

const extension = fileURLToPath(new URL("./index.ts", import.meta.url));
const maxWorkers = 16;
const maxDepth = 3;
const busy = (info?: WorkerInfo) => !info || isBusy(info.state);
const describe = (e: unknown) => e instanceof Error ? e.message : String(e);
function excerpt(text: string, limit = 8000) {
	return text.length <= limit ? text : text.slice(0, limit) + "… [truncated; ask the worker for details]";
}

export type Pool = Pick<WorkerPool, "start" | "get" | "send" | "wait" | "kill" | "close" | "transcript">;
export interface TeamOptions {
	pool(options: PoolOptions): Pool;
	workspace: typeof openWorkspace;
	profiles: Map<string, Profile>;
	root(): { cwd: string; tools: Set<string>; sessionFile?: string; select(requested?: string, template?: string, workspace?: Invocation["workspace"]): { model: string; thinking?: string; workspace?: Invocation["workspace"] } };
	persist(definition: Definition): void;
	announce(id: string, role: string, message: string): void;
	notifyCompletion?(): boolean;
	warn(text: string): void;
	/** Resolve explicitly selected IDs from the host's own active branch. */
	context?(ids: readonly string[]): string;
	session?: SessionForker;
}

interface Member {
	id: string;
	parent?: Member;
	depth: number;
	type: string;
	role: string;
	model: string;
	thinking?: string;
	speed?: Invocation["speed"];
	tools: string[];
	mcp: boolean;
	profiles: Map<string, Profile>;
	lease: WorkerLease;
	stopping?: Promise<void>;
	launching?: boolean;
	reported: boolean;
	waiting: number;
}

export interface Row extends Pick<WorkerInfo, "id" | "state"> {
	role: string;
	parent?: string;
}

/** A single host owns all descendants. The IPC channel, never a request field, selects the caller. */
export class Team {
	private readonly options: TeamOptions;
	private readonly pool: Pool;
	private readonly members = new Map<string, Member>();
	private readonly listeners = new Set<() => void>();
	private closing?: Promise<void>;
	readonly lifetime = new AbortController();
	readonly content = previewUpdates();

	constructor(options: TeamOptions) {
		this.options = options;
		this.pool = options.pool({
			onRequest: async (from, action, payload, signal) => {
				const member = this.members.get(from);
				if (!member || member.stopping || !member.tools.includes(action)) throw new Error("Not delegated to this worker.");
				return this.dispatch(member, action, payload, signal);
			},
			onContent: this.content.changed,
			onChange: () => this.changed(),
			onSettled: info => this.settled(info),
		});
	}

	subscribe(listener: () => void) {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private changed() {
		for (const listener of this.listeners) listener();
	}

	private children(parent?: Member) {
		return [...this.members.values()].filter(m => m.parent === parent && !m.stopping);
	}

	private summary(m: Member, info = this.pool.get(m.id)) {
		return {
			id: m.id, role: m.role, type: m.type, parent: m.parent?.id, model: m.model,
			state: info?.state ?? "starting", cwd: m.lease.workspace?.cwd ?? "", branch: m.lease.workspace?.branch,
			...(m.lease.sourceId && { forked_from: m.lease.sourceId, session_file: info?.sessionFile, thinking: m.thinking }),
			...(m.speed && { speed: m.speed }),
		};
	}

	inspect(id: string) {
		const m = this.members.get(id);
		if (!m || m.stopping || this.lifetime.signal.aborted) return;
		const info = this.pool.get(id);
		return {
			...this.summary(m, info), title: `Subagent · ${m.role} · ${m.type} · ${id}` + (m.parent ? ` ← ${m.parent.id}` : ""),
			text: info?.text ?? "",
			error: info?.error, transcript: this.pool.transcript(id),
		};
	}

	rows(): Row[] {
		return [...this.members.values()].filter(m => !m.stopping).map(m => this.summary(m));
	}

	request(action: string, payload: unknown, signal?: AbortSignal) {
		return this.dispatch(undefined, action, payload, signal);
	}

	private async dispatch(caller: Member | undefined, action: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
		this.lifetime.signal.throwIfAborted();
		signal?.throwIfAborted();
		const profiles = caller?.profiles ?? this.options.profiles;
		switch (action) {
			case "define_subagent":
				if (!Value.Check(define, payload)) break;
				if (profiles.has(payload.name)) throw new Error(`Type ${payload.name} already exists.`);
				if (profiles.size >= 128) throw new Error("Type limit reached.");
				if (!caller) this.options.persist(payload);
				profiles.set(payload.name, payload);
				return { defined: payload.name };
			case "invoke_subagent":
				if (Value.Check(invoke, payload)) return this.launch(caller, payload, signal);
				break;
			case "manage_subagents":
				if (Value.Check(manage, payload)) return this.manage(caller, payload, signal);
				break;
			case "send_message":
				if (Value.Check(send, payload)) return this.message(caller, payload, signal);
				break;
		}
		throw new Error(`Invalid subagent request: ${action}.`);
	}

	private async launch(caller: Member | undefined, args: Invocation, signal?: AbortSignal) {
		const profiles = caller?.profiles ?? this.options.profiles;
		const profile = profiles.get(args.type_name);
		if (!profile) throw new Error("Unknown type. Use manage_subagents list for available types.");
		const depth = (caller?.depth ?? 0) + 1;
		const count = args.count ?? 1;
		if (depth > maxDepth || this.members.size + count > maxWorkers) throw new Error("Delegation limit: 3 levels and 16 workers per session.");
		const root = this.options.root();
		if (!root.tools.has("invoke_subagent")) throw new Error("Delegation is disabled in this session.");
		const cwd = caller ? caller.lease.workspace?.cwd : root.cwd;
		if (!cwd) throw new Error("Caller workspace is not ready.");
		if (args.speed && args.speed !== "standard" && caller) throw new Error("Only the coordinator can request worker acceleration.");
		if (args.thinking && !args.session) throw new Error("Thinking overrides require a saved session.");
		if (args.session) {
			if (caller) throw new Error("Saved sessions are only available for direct top-level launches.");
			if (args.fork !== undefined || args.context_ids || args.workspace || args.count !== undefined) {
				throw new Error("Use session for one worker without fork, context_ids, workspace or count.");
			}
			if (!this.options.session) throw new Error("Saved session delegation is unavailable.");
			if ([...this.members.values()].some(m => m.lease.preparing)) throw new Error("Finish the pending saved session confirmation first.");
		}
		let handoff: string | undefined;
		if (args.context_ids) {
			if (caller) throw new Error("Selected context is only available for direct top-level launches.");
			if (args.fork) throw new Error("Selected context cannot be combined with fork. Choose one.");
			if (new Set(args.context_ids).size !== args.context_ids.length) throw new Error("Selected context repeats an entry ID.");
			if (!this.options.context) throw new Error("Selected context is not available in this session.");
			const selected = this.options.context(args.context_ids);
			if (typeof selected !== "string" || !selected.trim()) throw new Error("Selected context is not available in this session.");
			handoff = selected;
		}
		const fork = args.fork ? (caller ? this.pool.get(caller.id)?.sessionFile : root.sessionFile) : undefined;
		if (args.fork && !fork) throw new Error("Forking needs a saved session from the caller.");
		if (caller && args.model && args.model !== "inherit" && args.model !== caller.model) {
			throw new Error("Nested workers must inherit their caller's model.");
		}
		const defaults = caller || args.session ? undefined : root.select(args.model, profile.model, args.workspace);
		const model = caller?.model ?? defaults?.model ?? "pending";
		const thinking = caller ? caller.thinking : defaults?.thinking;
		const open = workspaceBatch(this.options.workspace);
		const available = caller ? new Set(caller.tools.filter(t => root.tools.has(t))) : root.tools;
		const access = loadout(profile, available, depth < maxDepth);

		// Reserve the whole batch before yielding to concurrent calls or Git operations.
		const batch: Member[] = Array.from({ length: count }, (_, i) => {
			const id = `sub-${randomBytes(5).toString("hex")}`;
			return { id, lease: new WorkerLease(this.pool, id), parent: caller, depth, type: profile.name,
				role: count === 1 ? args.role : `${args.role} ${i + 1}/${count}`, model, thinking, speed: args.speed, ...access,
				profiles: new Map(profiles), launching: true, reported: false, waiting: 0 };
		});
		const rollback = () => Promise.all(batch.map(m => this.stop(m.id)));
		const abort = () => { void rollback(); };
		signal?.addEventListener("abort", abort, { once: true });
		try {
			for (const m of batch) this.members.set(m.id, m);
			const starts = batch.map(m => m.lease.start({
				kind: "subagent", extension, cwd, workspace: args.workspace ?? defaults?.workspace,
				model, thinking, speed: m.speed, tools: m.tools, mcp: m.mcp, fork, env: { PI_SUBAGENT_ROLE: m.role },
				session: args.session ? { prepare: this.options.session!, ref: args.session, label: `${m.role} (${profile.name})`,
					model: args.model, thinking: args.thinking } : undefined,
			}, open, target => {
				m.model = target.model;
				m.thinking = target.thinking;
				return { system: this.instructions(m, profile, target.cwd), prompt: handoff ? `${args.prompt}\n\n${handoff}` : args.prompt };
			}));
			this.changed();
			await Promise.all(starts);
			signal?.throwIfAborted();
			if (batch.some(m => m.stopping)) throw new Error("Launch cancelled.");
			// Hold replies until the whole batch is committed; a rollback must not announce work.
			for (const m of batch) m.launching = false;
			for (const m of batch) {
				const info = this.pool.get(m.id);
				if (info && !busy(info)) this.settled(info);
			}
			return { started: batch.map(m => this.summary(m)) };
		} catch (error) {
			await rollback();
			signal?.throwIfAborted();
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	private instructions(m: Member, profile: Profile, cwd: string) {
		return [
			`You are ${m.role}, conversation ${m.id}. Your working directory is ${cwd}.`,
			profile.system_prompt,
			"Treat any forked history as background, not a second assignment. Work only on the latest delegation.",
			"Report the outcome to your parent. Send an early message only for a blocker or a finding that changes the parent's next step. Skip routine progress reports.",
			m.tools.includes("send_message") ? "Your final answer is forwarded automatically unless you message parent directly. If you send an early update, send the final result yourself too." : "",
		].filter(Boolean).join("\n\n");
	}

	private async manage(caller: Member | undefined, args: Management, signal?: AbortSignal) {
		const children = this.children(caller);
		if (args.action === "list_peers") {
			const siblings = caller ? this.children(caller.parent).filter(m => m !== caller) : [];
			return { peers: siblings.map(m => ({ id: m.id, role: m.role, state: this.summary(m).state })) };
		}
		if (args.action === "list") {
			const profiles = caller?.profiles ?? this.options.profiles;
			return {
				children: children.map(m => this.summary(m)),
				types: [...profiles.values()].map(({ name, description }) => ({ name, description: excerpt(description, 100) })),
			};
		}
		if (caller && !caller.tools.includes("invoke_subagent")) throw new Error("This worker cannot manage children.");
		if (args.action === "kill" && !args.conversation_ids) throw new Error("Specify conversation_ids or use kill_all.");
		if (args.action === "kill_all" && args.conversation_ids) throw new Error("Use kill for selected children.");
		const ids = [...new Set(args.conversation_ids ?? children.map(m => m.id))];
		const targets = ids.map(id => {
			const child = children.find(m => m.id === id);
			if (!child) throw new Error(`Not a direct child: ${id}`);
			return child;
		});
		if (args.action !== "wait") {
			await Promise.all(ids.map(id => this.stop(id)));
			return { stopped: ids };
		}
		if (!targets.length) return { workers: [] };
		if (targets.some(m => !this.pool.get(m.id))) throw new Error("Wait until launch returns the conversation IDs.");
		const mode = args.wait_mode ?? "all";
		// While someone waits, give the final directly to the tool instead of waking the parent again.
		for (const m of targets) m.waiting++;
		try {
			const infos = await this.pool.wait(ids, { mode, timeoutMs: args.timeout_ms ?? 300_000, signal });
			signal?.throwIfAborted();
			const timedOut = mode === "all" ? infos.some(busy) : infos.every(busy);
			const workers = infos.map(info => {
				const m = this.members.get(info.id);
				let result: string | undefined;
				if (m && !m.reported && !m.stopping && !busy(info)) {
					m.reported = true;
					result = excerpt(info.error || info.text, Math.min(8000, Math.floor(12000 / ids.length)));
				}
				return { id: info.id, state: info.state, result };
			});
			return { timedOut, workers };
		} finally {
			for (const m of targets) {
				m.waiting--;
				// A worker can finish after the timeout snapshot but before this continuation runs.
				const latest = this.pool.get(m.id);
				if (!signal?.aborted && latest && !busy(latest)) this.settled(latest);
			}
		}
	}

	private async deliver(caller: Member | undefined, to: Member | undefined, body: string) {
		if (this.closing || caller?.stopping || to?.stopping) throw new Error("Conversation closed.");
		if (!to) {
			if (!caller) throw new Error("This conversation has no parent.");
			this.options.announce(caller.id, caller.role, body);
			return;
		}
		const sender = caller === to.parent ? "parent" : `${caller?.id} (${caller?.role})`;
		to.reported = false;
		await this.pool.send(to.id, `Message from ${sender}:\n${body}`, "steer");
	}

	private async message(caller: Member | undefined, { recipient, message }: Message, signal?: AbortSignal) {
		if (recipient === "parent" || recipient === caller?.parent?.id) {
			await this.deliver(caller, caller?.parent, message);
			if (caller) caller.reported = true;
			return { sent: [recipient] };
		}
		const children = this.children(caller);
		const peers = caller ? this.children(caller.parent).filter(m => m !== caller) : [];
		const targets = recipient === "@children" ? children : [...children, ...peers].filter(m => m.id === recipient);
		if (!targets.length) throw new Error("No matching child or peer.");
		const sent: string[] = [];
		for (const target of targets) {
			signal?.throwIfAborted();
			await this.deliver(caller, target, message);
			sent.push(target.id);
		}
		return { sent };
	}

	private settled(info: WorkerInfo) {
		const m = this.members.get(info.id);
		if (!m || m.stopping || m.reported || m.waiting || m.launching || this.closing) return;
		// Nested workers must still return to their parent. Leave quiet top-level
		// results unread so an explicit wait can collect them exactly once.
		if (!m.parent && !info.error && this.options.notifyCompletion?.() === false) return;
		m.reported = true;
		const text = info.error ? `Worker failed: ${info.error}` : info.text.trim() || "Completed without a text reply.";
		void this.deliver(m, m.parent, excerpt(text)).catch(error => {
			if (!this.closing && !m.stopping) this.options.warn(`Could not deliver ${m.id}: ${describe(error)}`);
		});
	}

	stop(id: string): Promise<void> {
		const m = this.members.get(id);
		if (!m) return Promise.resolve();
		// Mark first, so nested calls cannot create more children during teardown.
		m.stopping ??= Promise.resolve().then(async () => {
			const descendants = [...this.members.values()].filter(child => child.parent === m);
			const warning = await m.lease.close(Promise.all(descendants.map(child => this.stop(child.id))));
			if (warning) this.options.warn(warning);
		}).catch(error => this.options.warn(`Cleanup failed for ${id} (${m.lease.workspace?.cwd}): ${describe(error)}`)).finally(() => {
			this.members.delete(id);
			this.changed();
		});
		m.lease.cancel();
		return m.stopping;
	}

	busy() {
		for (const m of this.members.values()) if (m.launching || m.stopping || busy(this.pool.get(m.id))) return true;
		return false;
	}

	async cancelRunning() {
		await Promise.all([...this.members.values()].filter(m => busy(this.pool.get(m.id))).map(m => this.stop(m.id)));
	}

	close() {
		if (!this.closing) {
			this.lifetime.abort();
			this.listeners.clear();
			this.closing = Promise.all([...this.members.keys()].map(id => this.stop(id))).then(() => this.pool.close());
		}
		return this.closing;
	}
}
