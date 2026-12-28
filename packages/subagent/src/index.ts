import { getAgentDir, truncateHead, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerActivityPanel } from "@nothankyouzzz/pi-contracts/activity";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { choices, offerSettings, onOff, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { callHost, WorkerPool, bindWorkerScope, interactivePool, selectedContext, openWorkspace, workerInbox, workerModel, workerWorkspace, offerWorkerSettings } from "@nothankyouzzz/pi-workers/extension";
import { Value } from "typebox/value";
import { availableTools, profiles } from "./profiles.ts";
import { define, tools } from "./protocol.ts";
import { show } from "./roster.ts";
import { Team, type TeamOptions } from "./team.ts";

const entry = "pi-subagent:definition";
const message = "pi-subagent:reply";

function register(pi: ExtensionAPI, request: typeof callHost, allow?: Set<string>) {
	for (const tool of tools) {
		if (allow && !allow.has(tool.name)) continue;
		pi.registerTool<typeof tool.parameters>({
			...tool,
			async execute(_id, args, signal) {
				const data = await request(tool.name, args, signal);
				const result = truncateHead(JSON.stringify(data), { maxBytes: 48000, maxLines: 1900 });
				const text = result.truncated ? result.content + "\n[Response truncated at 48 KB; narrow the request.]" : result.content;
				return { content: [{ type: "text", text }], details: undefined };
			},
		});
	}
}

export function bindWorker(pi: ExtensionAPI, env: NodeJS.ProcessEnv, request = callHost) {
	const allowed = bindWorkerScope(pi, "subagent", env);
	if (!allowed) return;
	pi.on("session_start", () => {
		const role = plainLine(env.PI_SUBAGENT_ROLE ?? "Worker");
		pi.setSessionName(`${role} · ${env.PI_TEAM_ID}`);
	});
	register(pi, request, allowed);
}

export function bindHost(pi: ExtensionAPI, deps: Pick<TeamOptions, "pool" | "workspace"> & { agentDir(): string }) {
	offerWorkerSettings(pi, deps.agentDir);
	const prefs = choices("subagents", { completion: onOff }, deps.agentDir());
	offerSettings(pi, { id: "subagents", category: "workers", items: () => [
		prefs.item("completion", "Subagent completion notices", "When off, use manage_subagents wait for results. Errors and direct messages are still delivered.",
			value => value === "On" ? "Completed subagents can wake an idle coordinator and use model tokens." : undefined),
	] });
	const inbox = workerInbox(pi, message);
	let team: Team | undefined;
	const shutdown = async () => {
		inbox.reset();
		const active = team;
		team = undefined;
		await active?.close();
	};
	const start = async (_event: unknown, ctx: ExtensionContext) => {
		await shutdown();
		const warn = (text: string) => {
			if (ctx.hasUI) ctx.ui.notify(plainLine(text), "warning");
		};
		const types = await profiles(deps.agentDir(), warn);
		for (const item of ctx.sessionManager.getBranch()) {
			if (item.type !== "custom" || item.customType !== entry || !Value.Check(define, item.data)) continue;
			if (!types.has(item.data.name)) types.set(item.data.name, item.data);
		}
		team = new Team({
			workspace: deps.workspace, profiles: types, warn,
			notifyCompletion: () => prefs.get("completion") === "On",
			context: ids => selectedContext(ctx.sessionManager, ids),
			pool: options => deps.pool(interactivePool(pi, ctx, "subagents", options)),
			root: () => {
				if (!ctx.isProjectTrusted()) throw new Error("Review the project and use /trust in Pi before starting subagents.");
				return {
					cwd: ctx.cwd, sessionFile: ctx.sessionManager.getSessionFile(), tools: availableTools(pi),
					workspace: () => workerWorkspace(deps.agentDir()),
					select: (requested, template) => workerModel(ctx, deps.agentDir(), requested, template),
				};
			},
			persist: definition => pi.appendEntry(entry, definition),
			announce(id, role, body) {
				inbox.send(ctx, `Subagent ${id} (${role}):\n${body}`);
			},
		});
	};
	pi.on("session_start", start);
	pi.on("session_tree", start);
	pi.on("session_shutdown", shutdown);
	pi.on("agent_settled", async ({ aborted }) => {
		inbox.settled(aborted);
		if (aborted) await team?.cancelRunning();
	});
	register(pi, async (action, data, signal) => {
		if (!team) throw new Error("Subagent session is not ready.");
		return team.request(action, data, signal);
	});
	offerActivityPanel(pi, "subagents", async (ctx, id) => {
		if (team?.inspect(id)) await show(team, ctx, id);
	});
	pi.registerCommand("subagents", {
		description: "Inspect subagent conversations or stop a worker tree",
		async handler(_args, ctx) {
			const active = team;
			if (!active || ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("Use manage_subagents list outside the Pi terminal.", "info");
				return;
			}
			await show(active, ctx);
		},
	});
}

export default function subagent(pi: ExtensionAPI) {
	if (isWorker()) bindWorker(pi, process.env);
	else bindHost(pi, { agentDir: getAgentDir, pool: options => new WorkerPool(options), workspace: openWorkspace });
}
