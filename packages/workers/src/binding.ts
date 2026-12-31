import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerWorkerRefusal, providerCapabilities } from "@nothankyouzzz/pi-contracts";
import { callHost, inputRefused, speedReady } from "./ipc.ts";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { isBusy, type PoolOptions, type WorkerOptions, type WorkerState } from "./types.ts";

/** The dashboard needs text deltas, the footer only needs distinct counts.
 * Keep the two subscriptions independent without polling or walking the pool. */
export function trackActivity(options: PoolOptions, publish: (count: number) => void): PoolOptions {
	const active = new Set<string>();
	return {
		...options,
		onChange(info) {
			options.onChange?.(info);
			const before = active.size;
			if (isBusy(info.state)) active.add(info.id);
			else active.delete(info.id);
			if (before !== active.size) publish(active.size);
		},
	};
}

/** Both hosts use the same event shape. Text deltas never reach the bus. */
export function interactivePool(pi: ExtensionAPI, ctx: ExtensionContext, source: "subagents" | "swarm", options: PoolOptions): PoolOptions {
	if (ctx.mode !== "tui") return options;
	const last = new Map<string, WorkerState>();
	const title = source === "swarm" ? "Swarm" : "Subagent";
	const label = source === "swarm" ? "swarm" : "agents";
	return trackActivity({
		...options, capturePreview: true,
		onChange(info) {
			options.onChange?.(info);
			const { id, state } = info;
			if (last.get(id) === state) return;
			if (state === "stopped") last.delete(id);
			else last.set(id, state);
			publishActivity(pi, {
				source, id, label: title + " " + id,
				state: state === "stopped" ? "removed" : state === "failed" ? "failed" : isBusy(state) ? "running" : "done",
				detail: state,
			});
		},
	}, count => statusline.publish(ctx, source, count ? `${label} ${count}` : undefined));
}

/** Subscribe only while a preview is mounted. No idle timers or text copies. */
export function previewUpdates() {
	const listeners = new Set<(id: string) => void>();
	return {
		changed(id: string) { for (const listener of listeners) listener(id); },
		watch(selected: () => string, render: () => void) {
			let frame: NodeJS.Timeout | undefined;
			const listener = (id: string) => {
				if (frame || selected() !== id) return;
				frame = setTimeout(() => { frame = undefined; render(); }, 16);
				frame.unref?.();
			};
			listeners.add(listener);
			return () => { clearTimeout(frame); listeners.delete(listener); };
		},
	};
}

// There is exactly one worker per child process. The package can arrive twice,
// through normal package discovery and through the explicit CLI extension path.
// Share only the claim, not a session, pool, callback or permission list.
const claimed = Symbol.for("@nothankyouzzz/pi-workers:bound");

export function bindWorkerScope(pi: ExtensionAPI, kind: WorkerOptions["kind"], env = process.env) {
	if (env.PI_TEAM_KIND !== kind || !env.PI_TEAM_ID || Reflect.has(process, claimed)) return;
	const allowed = new Set((env.PI_TEAM_TOOLS ?? "").split(",").filter(Boolean));
	Reflect.set(process, claimed, true);
	const withdraw = offerWorkerRefusal?.(pi, async code => { await callHost(inputRefused, code); });
	pi.on("session_shutdown", () => {
		withdraw?.();
		Reflect.deleteProperty(process, claimed);
	});
	pi.on("cache_warming_decision", () => ({ action: "stop" }));
	// Pi awaits resources_discover after all session_start handlers and before
	// accepting RPC commands. Check the child's provider, not the host's route.
	const speed = env.PI_WORKER_SPEED;
	if (speed) pi.on("resources_discover", async (_, ctx) => {
		const model = ctx.model;
		const state = model && providerCapabilities(ctx.modelRegistry, model.provider)?.getSpeed?.(model);
		if (state?.selected === speed && state.available.includes(speed)) await callHost(speedReady, speed);
	});
	// --tools selects the initial loadout. Extensions can also register tools
	// later, so filter the model-facing list and enforce at execution as well.
	pi.on("before_agent_start", event => {
		const options = event.systemPromptOptions;
		options.selectedTools = options.selectedTools.filter(name => allowed.has(name));
	});
	pi.on("tool_call", event => {
		if (!allowed.has(event.toolName)) return { block: true, reason: "Tool not delegated to this worker." };
	});
	return allowed;
}
