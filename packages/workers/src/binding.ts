import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PoolOptions, WorkerOptions } from "./types.js";

/** The dashboard needs text deltas, the footer only needs distinct counts.
 * Keep the two subscriptions independent without polling or walking the pool. */
export function trackActivity(options: PoolOptions, publish: (count: number) => void): PoolOptions {
	const active = new Set<string>();
	return {
		...options,
		onChange(info) {
			options.onChange?.(info);
			const before = active.size;
			if (info.state === "working" || info.state === "starting") active.add(info.id);
			else active.delete(info.id);
			if (before !== active.size) publish(active.size);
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
	pi.on("session_shutdown", () => { Reflect.deleteProperty(process, claimed); });
	pi.on("cache_warming_decision", () => ({ action: "stop" }));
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
