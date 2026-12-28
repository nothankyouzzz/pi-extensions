import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { RequestMetrics, type Turn } from "./collector.ts";
import { finalStatus, liveStatus } from "./format.ts";
import { ENTRY_TYPE, History } from "./history.ts";
import { openDashboard } from "./dashboard.ts";

const TICK_MS = 150;
const THROTTLE_MS = 80;
const disabled = { enabled: false, persist: false };
const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && !isWorker();

function preferences(path: string) {
	const value = readPreferencesFile(path);
	if (value === undefined) return { enabled: true, persist: false };
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.entries(value).some(([k, v]) => !["enabled", "persist"].includes(k) || typeof v !== "boolean")) {
		throw new Error("Expected boolean enabled and persist settings.");
	}
	return { enabled: true, persist: false, ...value };
}

export default function metrics(pi: ExtensionAPI) {
	const path = join(getAgentDir(), "metrics.json");
	const history = new History();
	let loaded = false;
	let prefs = disabled;
	let request: RequestMetrics | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let lastPaint = 0;
	let pending: { turn: Turn; save: boolean } | undefined;

	function loadBranch(ctx: ExtensionContext) {
		if (!loaded) history.restore(ctx.sessionManager.getBranch());
		loaded = true;
	}

	function publish(ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		lastPaint = performance.now();
		const status = !prefs.enabled ? {} : request
			? liveStatus(request.progress(history.scale(request.identity), lastPaint))
			: finalStatus(history.turns.at(-1));
		const { ttft, tone } = status;
		statusline.publish(ctx, "ttft", tone && ttft ? ctx.ui.theme.fg(tone, ttft) : ttft);
		statusline.publish(ctx, "tps", status.tps);
	}

	function stop() {
		clearInterval(timer);
		timer = undefined;
		request = undefined;
		pending = undefined;
	}

	function clear(ctx: ExtensionContext) {
		stop();
		history.clear();
		loaded = true;
		publish(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		if (!interactive(ctx)) return;
		try {
			prefs = preferences(path);
		} catch (error) {
			prefs = disabled;
			ctx.ui.notify(`Metrics disabled. Check ${path}: ${error}`, "error");
		}
		if (prefs.enabled) loadBranch(ctx);
		publish(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!interactive(ctx)) return;
		stop();
		loaded = false;
		if (prefs.enabled) loadBranch(ctx);
		publish(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		prefs = disabled;
		clear(ctx);
		loaded = false;
	});

	function begin(ctx: ExtensionContext) {
		if (!prefs.enabled || !interactive(ctx)) return;
		stop();
		const { provider = "unknown", id: model = "unknown" } = ctx.model ?? {};
		request = new RequestMetrics({ provider, model }, ctx.thinkingLevel ?? pi.getThinkingLevel());
		publish(ctx);
		timer = setInterval(() => publish(ctx), TICK_MS);
		timer.unref?.();
	}

	// Start at turn_start for transports without a request hook. If present,
	// before_provider_request is a closer approximation of the actual send.
	pi.on("turn_start", (_event, ctx) => begin(ctx));
	pi.on("before_provider_request", (_event, ctx) => begin(ctx));
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.mode === "tui") request?.headers(event.status);
	});
	pi.on("message_update", (event, ctx) => {
		if (!request || ctx.mode !== "tui") return;
		const now = performance.now();
		if (request.update(event.assistantMessageEvent, now) && now - lastPaint >= THROTTLE_MS) publish(ctx);
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (!request || ctx.mode !== "tui" || message.role !== "assistant") return;
		const turn = request.finish(message, history.scale(message.model ? message : request.identity));
		stop();
		history.add(turn);
		pending = { turn, save: prefs.persist };
		publish(ctx);
	});

	pi.on("turn_end", ({ messageEntryId }, ctx) => {
		if (!prefs.enabled || ctx.mode !== "tui") return;
		const completed = pending;
		stop();
		if (!completed) {
			publish(ctx);
			return;
		}
		if (completed.save) {
			try {
				pi.appendEntry(ENTRY_TYPE, completed.turn);
				return;
			} catch (error) {
				ctx.ui.notify(`Could not record metrics in this session: ${error}`, "error");
			}
		}
		history.remember(messageEntryId, completed.turn);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!request && !pending) return;
		stop();
		publish(ctx);
	});

	async function command(args: string, ctx: ExtensionCommandContext) {
		if (!interactive(ctx)) {
			if (ctx.hasUI) ctx.ui.notify("/metrics requires the interactive TUI.", "warning");
			return;
		}
		const action = args.trim().toLowerCase().replace(/\s+/g, " ");
		if (!action) {
			loadBranch(ctx);
			return openDashboard(ctx, history, prefs, () => clear(ctx));
		}
		if (action === "clear") {
			clear(ctx);
			ctx.ui.notify("Metrics view cleared. Saved session entries are unchanged.", "info");
			return;
		}
		let change: Partial<typeof prefs>;
		switch (action) {
			case "on":
			case "off":
			case "toggle":
				change = { enabled: action === "toggle" ? !prefs.enabled : action === "on" };
				break;
			case "persist on":
			case "persist off":
				change = { persist: action === "persist on" };
				break;
			default:
				ctx.ui.notify("Usage: /metrics [on|off|toggle|clear|persist on|persist off]", "warning");
				return;
		}
		try {
			const next = { ...preferences(path), ...change };
			writePreferencesFile(path, next);
			prefs = next;
		} catch (error) {
			ctx.ui.notify(`Metrics unchanged. Check ${path}: ${error}`, "error");
			return;
		}
		if (!prefs.enabled) stop();
		else loadBranch(ctx);
		if (pending && !prefs.persist) pending.save = false;
		publish(ctx);
		ctx.ui.notify(`Metrics ${prefs.enabled ? "on" : "off"} · session recording ${prefs.persist ? "on" : "off"}`, "info");
	}

	const actions = ["on", "off", "toggle", "clear", "persist on", "persist off"];
	const options = {
		handler: command,
		getArgumentCompletions(prefix: string) {
			if (actions.includes(prefix)) return null;
			const matches = actions.filter(action => action.startsWith(prefix));
			return matches.length ? matches.map(value => ({ value, label: value })) : null;
		},
	};
	pi.registerCommand("metrics", {
		description: "Latency & throughput dashboard (/metrics on|off|toggle|clear|persist on|persist off)",
		...options,
	});
	pi.registerCommand("perf", { description: "Alias for /metrics", ...options });
}
