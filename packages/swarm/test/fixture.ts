import type { PoolOptions, WorkerInfo, WorkerOptions } from "@nothankyouzzz/pi-workers";
import type { SessionForker } from "@nothankyouzzz/pi-workers/extension";
import type { WorkspaceMode } from "@nothankyouzzz/pi-workers/workspace";
import type { Entry } from "../src/board.ts";
import type { Launch } from "../src/launch.ts";
import { Swarm } from "../src/swarm.ts";

export const launch: Launch = { cwd: "/fixture", model: "local/demo", tools: ["read", "swarm", "read_board", "post_message"] };

export function fixture(notifyCompletion = true, session?: SessionForker) {
	const live = new Map<string, WorkerInfo>();
	const started: { config: WorkerOptions; task: string }[] = [];
	const sent: { id: string; text: string }[] = [];
	const released: string[] = [];
	const opened: { mode: WorkspaceMode; id: string }[] = [];
	const killed: string[] = [];
	const notices: Entry[] = [];
	const pendingReports: Entry[] = [];
	const warnings: string[] = [];
	let callbacks: PoolOptions;
	const hooks = {
		async open(_id: string) {},
		async start(_id: string) {},
		async send(_id: string) {},
		async release(_id: string): Promise<string | undefined> { return undefined; },
	};
	const swarm = new Swarm({
		extension: "/fixture/src/index.ts", session,
		notifyCompletion: () => notifyCompletion,
		notify(e) { notices.push(e); pendingReports.push(e); },
		resetInbox() { pendingReports.length = 0; },
		warn: text => warnings.push(text),
		async open(cwd, mode, id) {
			opened.push({ mode, id });
			await hooks.open(id);
			return {
				cwd: mode === "inherit" ? cwd : `${cwd}/${id}`,
				branch: mode === "branch" ? `local/${id}` : undefined,
				async release() { released.push(id); return hooks.release(id); },
			};
		},
		pool(options) {
			callbacks = options;
			return {
				async start(config, task) {
					const { id, cwd, model } = config;
					started.push({ config, task });
					live.set(id, { id, model, cwd, state: "working", events: ["working"], text: "", sessionFile: `/${id}.jsonl` });
					await hooks.start(id);
				},
				async send(id, text) {
					sent.push({ id, text });
					await hooks.send(id);
					live.get(id)!.state = "working";
				},
				async setModel(id, model) { live.get(id)!.model = model; },
				async kill(id) { killed.push(id); live.delete(id); },
				async close() { live.clear(); },
				get: id => live.get(id),
				transcript: () => undefined,
			};
		},
	});
	const add = (name: string) => swarm.manage({ action: "add", name, brief: `Check ${name}` }, { launch });
	const request = (from: string, action: string, payload: unknown) =>
		callbacks.onRequest(from, action, payload, new AbortController().signal);
	const settle = (id: string, text = `Completed ${id}`, error?: string) => {
		const info = live.get(id)!;
		info.state = error ? "failed" : "idle";
		info.text = text;
		info.error = error;
		callbacks.onSettled!(info);
	};
	return { swarm, hooks, add, request, settle, live, started, sent, opened, killed, released, notices, pendingReports, warnings };
}
