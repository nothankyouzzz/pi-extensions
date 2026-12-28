import type { PoolOptions, WaitOptions, WorkerInfo, WorkerOptions } from "@nothankyouzzz/pi-workers";
import { self } from "../src/profiles.ts";
import { Team, type Pool, type TeamOptions } from "../src/team.ts";
import { tools } from "../src/protocol.ts";

export class FakePool implements Pool {
	options!: PoolOptions;
	starts: WorkerOptions[] = [];
	messages: { id: string; text: string; delivery: string }[] = [];
	workers = new Map<string, WorkerInfo>();
	closed = 0;
	waits: WaitOptions[] = [];
	killed: string[] = [];
	failStart?: number;
	onWait?: (ids: string[], options: WaitOptions) => Promise<void>;

	connect = (options: PoolOptions) => {
		this.options = options;
		return this;
	};

	async start(options: WorkerOptions) {
		this.starts.push(options);
		const { id, cwd, model } = options;
		const info: WorkerInfo = { id, cwd, model, state: "working", text: "", events: [], sessionFile: `/${id}.jsonl` };
		this.workers.set(id, info);
		if (this.starts.length === this.failStart) throw new Error("Startup rejected");
		this.options.onChange?.(info);
	}

	get(id: string) { return this.workers.get(id); }
	transcript() { return undefined; }

	async send(id: string, text: string, delivery = "followUp") {
		this.messages.push({ id, text, delivery });
		const info = this.get(id)!;
		info.state = "working";
		this.options.onChange?.(info);
	}

	settle(id: string, text: string, error?: string) {
		const info = this.get(id)!;
		Object.assign(info, { state: error ? "failed" : "idle", text, error });
		this.options.onChange?.(info);
		this.options.onSettled?.(info);
	}

	request(id: string, action: string, payload: unknown) {
		return this.options.onRequest(id, action, payload, new AbortController().signal);
	}

	async wait(ids: string[], options: WaitOptions = {}) {
		this.waits.push(options);
		await this.onWait?.(ids, options);
		options.signal?.throwIfAborted();
		return ids.map(id => this.get(id)!);
	}

	async kill(id: string) {
		this.killed.push(id);
		this.workers.delete(id);
	}

	async close() { this.closed++; }
}

export const active = ["read", "write", "bash", "mcp__test__one", "codemode", "dangerous_custom", ...tools.map(t => t.name)];
export const task = { type_name: "self", role: "Investigator", prompt: "Check the docs." };
export const lead = { name: "lead", description: "Can delegate", system_prompt: "Organize research.", enable_subagent_tools: true };

export function setup(overrides: Partial<TeamOptions> = {}) {
	const pool = new FakePool();
	const released: string[] = [];
	const warnings: string[] = [];
	const replies: string[] = [];
	const team = new Team({
		pool: pool.connect,
		root: () => ({ cwd: "/project", tools: new Set(active), sessionFile: "/root.jsonl", select: () => ({ model: "local/m", thinking: "high" }) }),
		profiles: new Map([["self", self], [lead.name, lead]]),
		workspace: async (cwd, mode, id) => ({
			cwd: mode === "inherit" ? cwd : `${cwd}/${mode}-${id}`,
			branch: mode === "branch" ? `branch-${id}` : undefined,
			async release() { released.push(id); return mode === "branch" ? `Retained ${id}` : undefined; },
		}),
		persist() {}, warn(text) { warnings.push(text); }, announce(_id, _role, body) { replies.push(body); },
		...overrides,
	});
	return { team, pool, released, warnings, replies };
}
