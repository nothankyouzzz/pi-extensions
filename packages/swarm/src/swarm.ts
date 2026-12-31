import type { PoolOptions, WorkerInfo, WorkerPool } from "@nothankyouzzz/pi-workers";
import type { openWorkspace } from "@nothankyouzzz/pi-workers/workspace";
import { Value } from "typebox/value";
import { Board, coordinator, type Entry, general, key, preview } from "./board.ts";
import { previewUpdates, resolveModelId, WorkerLease, workspaceBatch, type SessionForker } from "@nothankyouzzz/pi-workers/extension";
import { assignments, instructions, type Launch } from "./launch.ts";
import { type Management, type Post, postSchema, readSchema, type Wait, workerSchema } from "./schema.ts";

type Pool = Pick<WorkerPool, "start" | "send" | "setModel" | "kill" | "close" | "get" | "transcript">;

interface Services {
	pool(options: PoolOptions): Pool;
	open: typeof openWorkspace;
	session?: SessionForker;
	extension: string;
	notify(entry: Entry): void;
	previewLength?(): number;
	notifyCompletion?(): boolean;
	resetInbox(): void;
	warn(text: string): void;
}

interface Run {
	notify: boolean;
	last?: Entry;
}

interface Member {
	name: string;
	brief: string;
	title?: string;
	tasks?: Launch["shared"];
	model: string;
	tools: string[];
	lease: WorkerLease;
	thinking?: string;
	speed?: Management["speed"];
	stopping?: Promise<string | undefined>;
	switching?: boolean;
	run?: Run;
	result?: Entry;
	inbox: Entry[];
	peerWakes: number;
	cursor: number;
}

const describe = (e: unknown) => e instanceof Error ? e.message : String(e);
const maxMembers = 16;
const maxPeerWakes = 2;

/** A single active Pi session owns the board, worker identities, and notification budget. */
export class Swarm {
	private teamBoard = new Board();
	private closing?: Promise<{ stopped: string[]; warnings: string[] }>;
	private services: Services;
	private pool: Pool;
	private members = new Map<string, Member>();
	private serial = 0;
	private observers = new Set<() => void>();
	private waiters = new Set<(entry?: Entry) => boolean>();
	private closed = false;
	private muted = false;
	private remaining = maxMembers;
	readonly content = previewUpdates();
	title = "Swarm";

	constructor(services: Services) {
		this.services = services;
		this.pool = services.pool({
			onRequest: (from, action, payload, signal) => this.workerRequest(from, action, payload, signal),
			onContent: this.content.changed,
			onChange: () => this.render(),
			onSettled: info => this.settled(info),
		});
	}

	observe(listener: () => void) {
		this.observers.add(listener);
		return () => this.observers.delete(listener);
	}

	private render() {
		for (const listener of this.observers) listener();
	}

	private publish(entry?: Entry, notify = false) {
		let consumed = false;
		for (const waiter of this.waiters) if (waiter(entry)) consumed = true;
		this.render();
		if (entry && notify && !consumed && !this.closed && !this.muted && this.remaining > 0) {
			this.remaining--;
			this.services.notify(entry);
		}
	}

	// Only a real new input replenishes automatic coordinator turns, not a worker follow-up.
	resume() {
		this.muted = false;
		this.remaining = maxMembers;
	}

	mute() {
		this.muted = true;
		for (const m of this.members.values()) {
			m.inbox = [];
			if (m.run) m.run.notify = false;
		}
	}

	private member(name?: string) {
		const member = this.members.get(key(name));
		if (!member || member.stopping) throw new Error(`Unknown worker: ${name}.`);
		return member;
	}

	private snapshot(m: Member, info = this.pool.get(m.name), publicView = false) {
		const state = m.stopping ? (this.members.get(m.name) === m ? "stopping" : "stopped") :
			m.switching ? "switching" : m.run ? (info?.state === "working" ? "working" : "starting") :
			m.result?.kind === "failure" ? "failed" : info?.state ?? "stopped";
		return {
			name: m.name, title: m.title, state, model: m.model, cwd: m.lease.workspace?.cwd, branch: m.lease.workspace?.branch,
			channels: this.board.subscriptions(m.name), pending: m.inbox.length, report: m.result?.id,
			...(!publicView && m.lease.sourceId && { forked_from: m.lease.sourceId, session_file: info?.sessionFile, thinking: m.thinking }),
			...(m.speed && { speed: m.speed }),
			result: m.result && preview(m.result, this.services.previewLength?.()),
		};
	}

	status(name?: string, publicView = false) {
		const members = name === undefined ? [...this.members.values()] : [this.member(name)];
		return {
			title: this.title, latest: this.board.latest, workers: members.map(m => this.snapshot(m, undefined, publicView)),
			channels: this.board.list().map(c => ({ channel: c.channel, archived: c.archived })),
		};
	}

	busy() {
		for (const m of this.members.values()) if (m.run || m.switching || m.stopping || m.inbox.length) return true;
		return false;
	}

	get board() { return this.teamBoard; }
	get disposed() { return this.closed; }

	inspect(name: string) {
		const member = this.members.get(name);
		if (!member || member.stopping || this.closed) return;
		const info = this.pool.get(name);
		return {
			...this.snapshot(member, info), title: `Swarm · @${name}` + (member.title ? " · " + member.title : "") +
				" · " + this.board.subscriptions(name).map(c => "#" + c).join(" "),
			text: info?.text ?? "", error: info?.error, transcript: this.pool.transcript(name),
		};
	}

	private async workerRequest(from: string, action: string, payload: unknown, signal: AbortSignal) {
		signal.throwIfAborted();
		const member = this.members.get(from);
		if (this.closed || !member?.run || member.stopping) throw new Error("No active worker run.");
		if (!member.tools.includes(action)) throw new Error("Disabled or coordinator-only request.");
		if (action === "post_message" && Value.Check(postSchema, payload)) return this.post(from, payload);
		if (action === "read_board" && Value.Check(readSchema, payload)) return this.board.read(from, payload);
		if (action === "swarm" && Value.Check(workerSchema, payload)) {
			if (payload.action === "status") return this.status(payload.name, true);
			if (payload.action !== "channel") {
				if (!member.tasks) throw new Error("No tasks were shared with this worker.");
				const action = payload.action === "task_list" ? "list" : payload.action === "task_claim" ? "claim" : "complete";
				return member.tasks(from, action, payload.task);
			}
			if (payload.name !== undefined && key(payload.name) !== from) throw new Error("Change only your own subscriptions.");
			const channels = this.board.manage(from, { ...payload, action: "channel" });
			this.publish();
			return channels;
		}
		throw new Error("Invalid or coordinator-only request.");
	}

	async manage(input: Management, options: { launch?: Launch; models?: string[]; signal?: AbortSignal } = {}) {
		const { signal, launch, models = [] } = options;
		signal?.throwIfAborted();
		if (this.closed) throw new Error("Session closed.");
		if (this.closing && input.action !== "close") throw new Error("Team is closing.");
		if (input.speed && input.action !== "add") throw new Error("Worker speed is only available for add.");
		if (input.session !== undefined && input.action !== "add") throw new Error("Session is only available for add.");
		if (input.thinking && !input.session) throw new Error("Thinking overrides require a saved session.");
		switch (input.action) {
			case "add": {
				if (!launch) throw new Error("Missing worker launch configuration.");
				return this.add(input, launch, signal);
			}
			case "status": return this.status(input.name);
			case "models": return { models };
			case "model": {
				const member = this.member(input.name);
				if (member.run || member.switching) throw new Error("Wait until the worker is idle.");
				if (member.lease.sourceId) throw new Error("A saved-session worker must keep its confirmed model.");
				if (member.speed && member.speed !== "standard") throw new Error("Start a new worker to change an accelerated worker's model.");
				const model = resolveModelId(models, input.model);
				member.switching = true;
				try {
					await this.pool.setModel(member.name, model);
					member.model = model;
				} finally {
					member.switching = false;
					await this.dispatch(member);
					this.publish();
				}
				return this.snapshot(member);
			}
			case "title": {
				const title = input.title?.trim();
				if (!title) throw new Error("Provide a title.");
				if (input.name !== undefined) this.member(input.name).title = title;
				else this.title = title;
				this.publish();
				return { title };
			}
			case "channel": {
				const name = input.name === undefined ? coordinator : this.member(input.name).name;
				const channels = this.board.manage(name, input);
				this.publish();
				return channels;
			}
			case "kill": {
				if (input.all && input.name) throw new Error("Specify name or all, not both.");
				return this.stopMembers(input.all ? [...this.members.values()] : [this.member(input.name)]);
			}
			case "close": {
				if (input.name) throw new Error("Close affects the whole team. Use kill to stop a named worker.");
				const result = await this.closeTeam();
				const summary = input.summary?.trim();
				return summary ? { ...result, summary } : result;
			}
		}
	}

	private async add(input: Management, launch: Launch, signal?: AbortSignal) {
		if (input.share_tasks && !launch.shared) throw new Error("Shared tasks require an active pi-tasks host.");
		const tasks = assignments(input, () => `worker-${++this.serial}`);
		if (input.session && (!this.services.session || tasks.length !== 1)) throw new Error("Saved sessions require one worker and an available session host.");
		if (this.members.size + tasks.length > maxMembers) throw new Error(`At most ${maxMembers} workers per session.`);
		const channels = (input.channels ?? [general]).map(ch => this.board.active(ch));
		for (const { name } of tasks) if (this.members.has(name)) throw new Error(`@${name} already exists.`);

		// Reserve the whole batch before yielding; every shard sees its peers, even during startup.
		const open = workspaceBatch(this.services.open);
		const members = tasks.map(({ name, brief }): Member => {
			const m: Member = {
				name, brief, title: input.title, model: launch.model, speed: input.speed, tools: launch.tools, run: { notify: true },
				tasks: input.share_tasks ? launch.shared : undefined,
				inbox: [], peerWakes: 0, cursor: this.board.latest,
				lease: new WorkerLease(this.pool, name),
			};
			this.members.set(name, m);
			for (const channel of channels) this.board.manage(name, { action: "channel", op: "subscribe", channel });
			return m;
		});
		this.render();
		const cancel = () => { for (const m of members) void this.stop(m); };
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const workers = await Promise.all(members.map(async m => {
				try {
					await m.lease.start({
						kind: "swarm", extension: this.services.extension, cwd: launch.cwd, workspace: input.workspace ?? launch.workspace,
						model: launch.model, tools: launch.tools, thinking: launch.thinking, speed: m.speed, fork: launch.fork,
						session: input.session ? { prepare: this.services.session!, ref: input.session,
							label: `@${m.name}${input.agent ? ` (${input.agent})` : ""}`, sharedTasks: input.share_tasks,
							model: input.model, thinking: input.thinking } : undefined,
					}, open, target => {
						m.model = target.model;
						m.thinking = target.thinking;
						const prompt = `Assignment for @${m.name} from @coordinator. Team: ${[...this.members.keys()].join(", ")}. ` +
							`Channels: ${channels.join(", ") || "none"}.\n${m.brief}` +
							(m.tasks ? "\nShared tasks: use swarm task_list, task_claim and task_complete with the shared name in task. Never act outside this assignment." : "") +
							(launch.context ? "\n\n" + launch.context : "");
						const system = instructions(m.name, launch.instructions) + (input.session ? "\nTreat forked history as background, not a second assignment." : "");
						return { system, prompt };
					});
					if (m.stopping) throw new Error("Start cancelled.");
					return this.snapshot(m);
				} catch (error) {
					const warning = await this.stop(m);
					return { name: m.name, error: describe(error), warning };
				}
			}));
			if (signal?.aborted) await Promise.all(members.map(m => this.stop(m)));
			signal?.throwIfAborted();
			return { workers };
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}

	private async stopMembers(members: Member[]) {
		const warnings = await Promise.all(members.map(m => this.stop(m)));
		return { stopped: members.map(m => m.name), warnings: warnings.filter(w => w !== undefined) };
	}

	// A board belongs to one team. Mark every worker as stopping before
	// dropping its board; do not admit a replacement until cleanup finishes.
	private closeTeam() {
		if (this.closing) return this.closing;
		this.closing = this.stopMembers([...this.members.values()]).finally(() => {
			this.closing = undefined;
		});
		this.teamBoard = new Board();
		this.title = "Swarm";
		this.serial = 0;
		this.services.resetInbox();
		this.publish();
		return this.closing;
	}

	private stop(m: Member) {
		return m.stopping ??= this.release(m);
	}

	private async release(m: Member) {
		let warning: string | undefined;
		try {
			warning = await m.lease.close();
		} catch (error) {
			warning = `Check ${m.lease.workspace?.cwd ?? m.name}: ${describe(error)}`;
		}
		this.members.delete(m.name);
		this.board.forget(m.name);
		if (warning) this.services.warn(warning);
		this.publish();
		return warning;
	}

	async dispose() {
		this.closed = true;
		this.mute();
		const release = this.closeTeam();
		this.observers.clear();
		await release;
		await this.pool.close();
	}

	async post(author: string, input: Post) {
		if (this.closed) throw new Error("Session closed.");
		if (this.closing) throw new Error("Team is closing.");
		const source = author === coordinator ? undefined : this.member(author).run;
		const { entry, unknown, duplicate } = this.board.post(author, input, name =>
			name === coordinator || (this.members.has(name) && !this.members.get(name)?.stopping));
		const receipt = { id: entry.id, unknown, duplicate, queued: [] as string[], boardOnly: [] as string[] };
		if (duplicate) return receipt;
		const sends: Promise<void>[] = [];
		if (source) source.last = entry;
		const relay = source?.notify && entry.targets.includes(coordinator);
		if (relay) source.notify = false;
		for (const name of entry.targets) {
			if (name === coordinator) continue;
			const m = this.member(name);
			if (this.muted || m.inbox.length >= 8 || (source && m.peerWakes >= maxPeerWakes)) {
				receipt.boardOnly.push(name);
				continue;
			}
			if (!source) m.peerWakes = 0;
			m.inbox.push(entry);
			receipt.queued.push(name);
			sends.push(this.dispatch(m));
		}
		this.publish(entry, relay);
		await Promise.all(sends);
		return receipt;
	}

	private async dispatch(m: Member) {
		if (m.run || m.stopping || m.switching || !m.inbox.length || this.closed || this.muted) return;
		const inbox = m.inbox.splice(0);
		const direct = inbox.some(e => e.author === coordinator);
		if (!direct) m.peerWakes++;
		const prompt = this.board.context(m.name, inbox, m.cursor);
		m.cursor = this.board.latest;
		const run = { notify: true };
		m.run = run;
		try {
			await this.pool.send(m.name, prompt);
		} catch (error) {
			if (!m.stopping && m.run === run) this.finish(m, "failure", describe(error));
		}
	}

	private settled(info: WorkerInfo) {
		const m = this.members.get(info.id);
		if (!m?.run || m.stopping || this.closed) return;
		const failed = info.state === "failed";
		this.finish(m, failed ? "failure" : "report", (failed ? info.error : info.text)?.trim() || info.state);
	}

	private finish(m: Member, kind: "report" | "failure", text: string) {
		const { notify, last } = m.run!;
		m.run = undefined;
		const repeat = kind === "report" && last?.message === text;
		m.result = repeat ? last : this.board.append(m.name, general, text, [], kind);
		if (kind === "failure") m.inbox = [];
		else void this.dispatch(m);
		this.publish(m.result, kind === "failure" || !!notify && this.services.notifyCompletion?.() !== false);
	}

	wait(input: Wait, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const { timeout_ms = 30_000, mode = "all", since, channel } = input;
		const board = since !== undefined || channel !== undefined;
		if ((input.name && input.names) || (board && (input.name || input.names))) {
			throw new Error("Wait for a name, names, or a board cursor, not a combination.");
		}
		// Closed channel names may not exist on the new board. Never resolve a
		// wait against a replacement worker, even if its name is reused.
		const ended = () => board ? { reason: "closed", ...this.board.read(coordinator, {}) } : { reason: "closed", workers: [] };
		if (this.closed || this.closing) return Promise.resolve(ended());
		const cursor = since ?? this.board.latest;
		const read = () => this.board.read(coordinator, { since: cursor, channel });
		const initial = board ? read() : undefined; // validate before subscribing
		if (initial?.messages.length) return Promise.resolve({ reason: "message", ...initial });
		let checked = initial?.latest;
		const names = input.names ?? (input.name === undefined ? [...this.members.keys()] : [input.name]);
		const members = board ? [] : names.map(n => this.member(n));
		return new Promise((resolve, reject) => {
			const remove = () => {
				clearTimeout(timer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", abort);
			};
			const abort = () => { remove(); reject(signal?.reason); };
			const finish = (reason: string, message?: Entry, page?: ReturnType<typeof read>) => {
				remove();
				resolve(board ? { reason, ...(page ?? read()) } : { reason, message: message && { ...message, message: preview(message, this.services.previewLength?.()) }, workers: members.map(m => this.snapshot(m)) });
			};
			const check = (entry?: Entry) => {
				if (this.closed || this.closing) { remove(); resolve(ended()); return false; }
				if (board) {
					if (checked === this.board.latest) return false;
					const page = read();
					checked = page.latest;
					if (!page.messages.length) return false;
					finish("message", undefined, page);
					return true;
				}
				const selected = members.some(m => m.name === entry?.author);
				const done = (m: Member) => !!m.stopping || (!m.run && !m.switching);
				if (selected && entry?.targets.includes(coordinator)) finish("message", entry);
				else if (!members.length || (mode === "all" ? members.every(done) : members.some(done))) finish("settled");
				return selected;
			};
			const timer = setTimeout(() => finish("timeout"), timeout_ms);
			this.waiters.add(check);
			signal?.addEventListener("abort", abort, { once: true });
			check();
		});
	}
}
