import { join } from "node:path";
import { sessionFiles } from "@nothankyouzzz/pi-kit/session-files";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";
import { offerSettings, toggle, showError, sessionGuard, onBranchChange } from "@nothankyouzzz/pi-kit/extension";
import { RequestMetrics, type Progress, type Turn } from "./collector.ts";
import { finalStatus, liveStatus, smoothRates } from "./format.ts";
import { ENTRY_TYPE, History } from "./history.ts";
import { openDashboard } from "./dashboard.ts";
import { loadSavedInsights, MAX_SESSIONS, openInsights } from "./insights.ts";

// One display clock. Deltas update measurements, not the render schedule.
const FRAME_MS = 33;
type Preferences = { enabled: boolean; persist: boolean; refreshMs?: number };
const disabled: Preferences = { enabled: false, persist: false };
const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && !isWorker();

function preferences(path: string): Preferences {
	const value = readPreferencesFile(path);
	const result: Preferences = { enabled: true, persist: false };
	if (value === undefined) return result;
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
	for (const [key, setting] of Object.entries(value)) {
		if (key === "refreshMs") {
			if (!Number.isInteger(setting) || setting < 16 || setting > 1000) throw new Error("refreshMs must be 16–1000 milliseconds.");
			result.refreshMs = setting;
		} else if (key === "enabled" || key === "persist") {
			if (typeof setting !== "boolean") throw new Error(`${key} must be a boolean.`);
			result[key] = setting;
		} else throw new Error(`Unknown setting: ${key}`);
	}
	return result;
}

export default function metrics(pi: ExtensionAPI) {
	const path = join(getAgentDir(), "metrics.json");
	const guard = sessionGuard(pi);
	const history = new History();
	let loaded = false;
	let prefs = disabled;
	let request: RequestMetrics | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let displayed: Progress | undefined;
	let published: { ttft?: string; tps?: string } | undefined;
	let pending: { turn: Turn; save: boolean } | undefined;
	let endTurn: (() => void) | undefined;

	function loadBranch(ctx: ExtensionContext) {
		if (!loaded) history.restore(ctx.sessionManager.getBranch());
		loaded = true;
	}

	function publish(ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		if (request) displayed = smoothRates(request.progress(history.scale(request.identity)), displayed);
		const status = !prefs.enabled ? {} : displayed ? liveStatus(displayed) : finalStatus(history.turns.at(-1));
		const { tone, tps } = status;
		const ttft = tone && status.ttft ? ctx.ui.theme.fg(tone, status.ttft) : status.ttft;
		// Each setStatus requests a Pi frame. The first-token time usually
		// stays constant throughout decoding, even as the rate changes.
		if (!published || published.ttft !== ttft) statusline.publish(ctx, "ttft", ttft);
		if (!published || published.tps !== tps) statusline.publish(ctx, "tps", tps);
		published = { ttft, tps };
	}

	function stop() {
		endTurn?.();
		endTurn = undefined;
		clearInterval(timer);
		timer = undefined;
		displayed = undefined;
		request = undefined;
		pending = undefined;
	}

	function clear(ctx: ExtensionContext) {
		stop();
		history.clear();
		loaded = true;
		publish(ctx);
	}

	pi.on("session_start", (event, ctx) => {
		if (!interactive(ctx)) return;
		if (event.reason === "reload") history.resumeReload(ctx.sessionManager);
		published = undefined;
		try {
			prefs = preferences(path);
		} catch {
			prefs = disabled;
			ctx.ui.notify(`Metrics disabled. Check ${path} or run /metrics on to inspect the error.`, "error");
		}
		if (prefs.enabled) loadBranch(ctx);
		publish(ctx);
	});

	onBranchChange(pi, (_event, ctx) => {
		if (!interactive(ctx)) return;
		stop();
		loaded = false;
		if (prefs.enabled) loadBranch(ctx);
		publish(ctx);
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "reload" && interactive(ctx) && prefs.enabled) history.prepareReload(ctx.sessionManager);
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
		timer = setInterval(() => publish(ctx), prefs.refreshMs ?? FRAME_MS);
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
		if (request.update(event.assistantMessageEvent)) publish(ctx);
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (!request || ctx.mode !== "tui" || message.role !== "assistant") return;
		const turn = request.finish(message, history.scale(message.model ? message : request.identity));
		stop();
		history.add(turn);
		pending = { turn, save: prefs.persist };
		endTurn = pi.on("turn_end", commit);
		publish(ctx);
	});

	function commit({ messageEntryId }: TurnEndEvent, ctx: ExtensionContext) {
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
				ctx.ui.notify("Could not save metrics for this turn. Check session storage or use /metrics persist off.", "error");
			}
		}
		history.remember(messageEntryId, completed.turn);
	}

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
		await update(change, ctx);
	}

	offerSettings(pi, { id: "metrics", category: "ui", items: () => [
		toggle("enabled", "Performance metrics", "Measure timing and throughput on future requests.", prefs.enabled, true,
			(enabled, ctx) => update({ enabled }, ctx)),
		toggle("persist", "Save timing samples", "Record future samples in the current Pi session log. No backfill.", prefs.persist, false,
			(persist, ctx) => update({ persist }, ctx), "Record timing metadata for future requests in saved sessions?"),
		{
			key: "refresh", label: "Metrics refresh interval", description: "Status updates during generation. Takes effect on the next request.",
			value: (prefs.refreshMs ?? FRAME_MS) + " ms", values: ["16 ms", "33 ms", "50 ms", "100 ms", "250 ms", "500 ms", "1000 ms"],
			fallback: "33 ms", apply: (value, ctx) => update({ refreshMs: Number.parseInt(value) }, ctx),
		},
	] });

	async function update(change: Partial<Preferences>, ctx: ExtensionCommandContext) {
		try {
			const next = { ...preferences(path), ...change };
			writePreferencesFile(path, next);
			prefs = next;
		} catch (error) {
			await showError(ctx, { title: "Metrics unchanged", summary: "Could not save your recording preference.",
				recovery: "Check the metrics settings file and its directory permissions, then try /metrics again.", error });
			return;
		}
		if (!prefs.enabled) stop();
		else loadBranch(ctx);
		if (pending && !prefs.persist) pending.save = false;
		publish(ctx);
		ctx.ui.notify(`Metrics ${prefs.enabled ? "on" : "off"} · session recording ${prefs.persist ? "on" : "off"}`, "info");
	}

	async function insights(args: string, ctx: ExtensionCommandContext) {
		if (!interactive(ctx)) {
			if (ctx.hasUI) ctx.ui.notify("/insights requires the interactive TUI.", "warning");
			return;
		}
		const action = args.trim().toLowerCase();
		if (!action) {
			loadBranch(ctx);
			return openInsights(ctx, history.turns, { scope: "branch" });
		}
		if (action !== "saved") {
			ctx.ui.notify("Usage: /insights [saved]", "warning");
			return;
		}
		const stamp = guard(ctx);
		if (!stamp || stamp.signal?.aborted) return;
		try {
			const cwd = ctx.sessionManager.getCwd?.() ?? stamp.cwd;
			const dir = ctx.sessionManager.getSessionDir?.();
			const infos = dir ? await sessionFiles(dir, MAX_SESSIONS + 1, { cwd, signal: stamp.ioSignal }) : [];
			if (!stamp.current() || stamp.signal?.aborted) return;
			const paths = infos.map(info => info.path);
			const { turns, sessions, available, truncated } = await loadSavedInsights(paths, undefined, stamp.ioSignal);
			if (!stamp.current() || stamp.signal?.aborted) return;
			return openInsights(ctx, turns, { scope: "saved", sessions, availableSessions: available, truncated });
		} catch (error) {
			if (!stamp.current() || stamp.signal?.aborted) return;
			await showError(ctx, { title: "Insights", summary: "Saved sessions could not be inspected.",
				recovery: "Check session folder access, or run /insights for this branch only.", error });
		}
	}

	pi.registerCommand("insights", {
		description: "Local usage, latency and failure report (/insights [saved])",
		handler: insights,
		getArgumentCompletions(prefix: string) {
			if (prefix === "saved") return null;
			return "saved".startsWith(prefix) ? [{ value: "saved", label: "saved" }] : null;
		},
	});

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
