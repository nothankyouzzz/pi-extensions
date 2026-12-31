import { offerActivityPanel, watchActivity, type Activity } from "@nothankyouzzz/pi-contracts/activity";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { onBranchChange, choices, offerSettings, offOn, replayActivity, showReport } from "@nothankyouzzz/pi-kit/extension";
import { visibleMessage } from "./history.ts";
import { clipText, formatTime, sanitizeLine } from "./text.ts";

export const RECAP_ON_RETURN_FLAG = "recap-on-return";
export const RECAP_IDLE_MS = 5 * 60_000;
const MAX_DECISIONS_SHOWN = 8;

type Excerpt = { id: string; text: string; time: string };
type RecapData = ReturnType<typeof recap>;
type RecapContext = Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager">;

export interface OpenDecision {
	source: string;
	id: string;
	label: string;
	detail?: string;
	state: "waiting" | "pending";
}

export interface RecapOptions {
	idleMs?: number;
	now?: () => number;
}

/** A factual excerpt, not a second model call. Never pair a new prompt with
 * an old answer or mistake an intermediate tool call for a final answer. */
export function recap(entries: readonly SessionEntry[]) {
	let request: Excerpt | undefined, reply: Excerpt | undefined;
	let tools = 0, failures = 0, edits = 0, partial = false;
	// In reverse order a direct result precedes the call with its dryRun flag.
	const batches = new Set<string>();
	// Count successful operations, not files. A preview is not a write.
	function countEdit(name: string, args?: Record<string, unknown>) {
		if (name === "edit" || name === "write") edits++;
		if (name !== "workspace__edit") return;
		if (!args) partial = true;
		else if (args.dryRun === undefined || args.dryRun === false) edits++;
		else if (args.dryRun !== true) partial = true;
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const m = entry.message;
		if (m.role === "toolResult") {
			tools++;
			if (m.isError) failures++;
			else if (m.toolName === "workspace__edit") batches.add(m.toolCallId);
			else countEdit(m.toolName);
			// A failed script can still have completed writes. Nested calls
			// aren't additional top-level results or additional tool errors.
			if (m.nestedCalls) {
				if (!m.nestedCalls.complete) partial = true;
				for (const call of m.nestedCalls.calls) {
					if (call.status === "ok") countEdit(call.name, call.arguments);
				}
			}
			continue;
		}
		if (batches.size && m.role === "assistant") {
			for (const part of m.content) {
				if (part.type === "toolCall" && part.name === "workspace__edit" && batches.delete(part.id)) {
					countEdit(part.name, part.arguments);
				}
			}
		}
		if (m.role !== "user" && (reply || m.role !== "assistant")) continue;
		const visible = visibleMessage(m);
		const time = formatTime(Date.parse(entry.timestamp));
		if (m.role === "user") {
			request = { id: entry.id, time, text: visible?.text ?? "(No text)" };
			break;
		}
		if (visible) reply = { id: entry.id, time, text: visible.text };
	}
	return { request, reply, tools, failures, edits, ...(partial || batches.size ? { partial: true } : {}) };
}

const unresolved = (state: Activity["state"]) => state === "pending" || state === "waiting";

/** Unresolved activity metadata only; never message, prompt or tool payloads. */
export function openDecisions(activities: Iterable<Activity>): OpenDecision[] {
	const result: OpenDecision[] = [];
	for (const item of activities) {
		if (!unresolved(item.state)) continue;
		const label = sanitizeLine(item.label).trim();
		if (!label) continue;
		const detail = item.detail ? sanitizeLine(item.detail).trim() : "";
		result.push({ source: item.source, id: item.id, label, ...(detail ? { detail } : {}), state: item.state });
	}
	return result;
}

function hasContent(data: RecapData, decisions: readonly OpenDecision[]) {
	return !!(data.request || data.reply || data.tools || decisions.length);
}

function plural(count: number, word: string) {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Counts and metadata shapes only. Automatic notices never copy message or
 * prompt text, activity labels, tool payloads or file paths. */
export function recapNotice(data: RecapData, decisions: number, why: "resume" | "idle"): string {
	const parts: string[] = [];
	if (data.request || data.reply) parts.push("last question and reply available");
	if (data.tools) parts.push(`${plural(data.tools, "tool result")}${data.failures ? ` (${plural(data.failures, "error")})` : ""}`);
	else if (data.failures) parts.push(plural(data.failures, "error"));
	if (data.edits || data.partial) parts.push(plural(data.edits, "successful edit/write") + (data.partial ? " (partial)" : ""));
	if (decisions) parts.push(plural(decisions, "open decision"));
	return `Recap after ${why}: ${parts.join(" · ") || "activity available"} · /recap`;
}

function summaryLine(data: RecapData, decisions: number) {
	const base = `${data.tools} tool results · ${data.edits} successful edits/writes${data.partial ? " (partial)" : ""} · ${data.failures} errors`;
	return decisions ? `${base} · ${plural(decisions, "open decision")}` : base;
}

export function registerRecap(pi: ExtensionAPI, options: RecapOptions = {}) {
	const prefs = choices("recap", { enabled: offOn, delay: ["5 min", "1 min", "15 min", "30 min", "60 min"] });
	const idleMs = () => Math.max(0, options.idleMs ?? (parseInt(prefs.get("delay")) * 60_000));
	const now = options.now ?? (() => Date.now());
	const activities = new Map<string, Activity>();
	let enabled = false, started = false, idleSince: number | undefined, lastOfferedKey: string | undefined;
	let unwatch: (() => void) | undefined;

	offerSettings(pi, { id: "recap", category: "context", items: () => [
		prefs.item("enabled", "Recap on return", "Offer local counts on resume or after an idle period. The launch flag overrides this default.",
			undefined, value => { enabled = value === "On"; }),
		prefs.item("delay", "Recap idle time", "Minimum time away before the return hint."),
	] });

	function recordActivity(item: Activity) {
		const key = item.source + "\0" + item.id;
		activities.delete(key);
		if (unresolved(item.state)) activities.set(key, item);
	}

	function attach() {
		if (unwatch || typeof pi.events?.on !== "function") return;
		unwatch = watchActivity(pi, recordActivity);
	}

	function snapshot(ctx: RecapContext) {
		return {
			data: recap(ctx.sessionManager.getBranch()),
			decisions: openDecisions([...activities.values()].reverse()),
		};
	}

	function stateKey(ctx: RecapContext, data: RecapData, decisions: readonly OpenDecision[]) {
		const manager = ctx.sessionManager;
		return [manager.getSessionId(), manager.getLeafId() ?? "", data.request?.id ?? "", data.reply?.id ?? "",
			data.tools, data.edits, data.partial, data.failures,
			...decisions.map(item => `${item.source}:${item.id}:${item.state}:${item.label}:${item.detail ?? ""}`)].join("\0");
	}

	function offer(ctx: RecapContext, why: "resume" | "idle") {
		if (!enabled || !ctx.hasUI) return;
		const { data, decisions } = snapshot(ctx);
		if (!hasContent(data, decisions)) return;
		const key = stateKey(ctx, data, decisions);
		if (key === lastOfferedKey) return;
		lastOfferedKey = key;
		ctx.ui.notify(recapNotice(data, decisions.length, why), "info");
	}

	attach();
	const command = {
		description: "Last question, latest response, tool results and open decisions on this branch · local only · --recap-on-return opt-in",
		async handler(args: string, ctx: ExtensionCommandContext) {
			const arg = sanitizeLine(args).trim();
			if (arg === `--${RECAP_ON_RETURN_FLAG}` || arg === `--no-${RECAP_ON_RETURN_FLAG}`) {
				enabled = arg === `--${RECAP_ON_RETURN_FLAG}`;
				if (ctx.hasUI) ctx.ui.notify(enabled ? "Recap on return enabled for this session." : "Recap on return disabled.", "info");
				return;
			}
			idleSince = undefined;
			const { data, decisions } = snapshot(ctx);
			const { request, reply, failures } = data;
			const summary = summaryLine(data, decisions.length);
			lastOfferedKey = stateKey(ctx, data, decisions);
			if (!ctx.hasUI || ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify(summary, "info");
				else if (ctx.mode === "print") process.stdout.write(summary + "\n");
				else process.stderr.write(summary + "\n"); // Leave protocol output alone.
				return;
			}
			await showReport(ctx, {
				width: 92, maxRows: 26, title: () => "Recap · Current branch",
				rows(theme: Theme, width: number) {
					const wrap = (text: string) => wrapTextWithAnsi(text, Math.max(12, width));
					const section = (name: string, value: Excerpt | undefined, max: number) => {
						if (!value) return [theme.fg("dim", "No " + name.toLowerCase() + " yet")];
						const { text, truncated } = clipText(value.text, max);
						return [theme.fg("accent", name) + theme.fg("muted", "   " + value.time + "   #" + value.id),
							...wrap(text + (truncated ? "…  (see /history)" : ""))];
					};
					const decisionRows = decisions.length
						? [theme.fg("accent", "Open decisions") + theme.fg("muted", "   activity metadata"),
							...decisions.slice(0, MAX_DECISIONS_SHOWN).flatMap(item => {
								const label = clipText(item.label, 120).text;
								const detail = item.detail ? ` — ${clipText(item.detail, 180).text}` : "";
								return wrap(theme.fg("muted", `[${item.source}] `) + label + detail + theme.fg("dim", ` (${item.state})`));
							}),
							...(decisions.length > MAX_DECISIONS_SHOWN
								? [theme.fg("dim", `… +${decisions.length - MAX_DECISIONS_SHOWN} more in /activity`)] : [])]
						: [theme.fg("dim", "No open decisions reported")];
					return [...section("Question", request, 480), "", ...section("Latest reply", reply, 1800),
						"", ...decisionRows, "", ...wrap(theme.fg(failures ? "warning" : "muted", summary))];
				},
			});
		},
	};
	if (typeof pi.registerFlag === "function") {
		pi.registerFlag(RECAP_ON_RETURN_FLAG, {
			description: "Offer a local recap after session resume or return from idle",
			type: "boolean", default: false,
		});
	}
	pi.registerCommand("recap", command);
	offerActivityPanel(pi, "agent", ctx => command.handler("", ctx));

	pi.on("session_start", (event, ctx) => {
		attach();
		if (started) activities.clear();
		started = true;
		enabled = prefs.get("enabled") === "On" || pi.getFlag?.(RECAP_ON_RETURN_FLAG) === true;
		idleSince = undefined;
		// "startup" is the first runtime; it resumes when the branch already has messages.
		if (event.reason === "resume" || event.reason === "startup") offer(ctx, "resume");
	});
	// A branch switch makes old activity and idle timing stale.
	onBranchChange(pi, event => {
		activities.clear();
		idleSince = undefined;
		// If Tasks restored first we just cleared its events. A later Tasks
		// handler will publish normally; the snapshot is bound to this leaf.
		if (event?.newLeafId !== undefined) replayActivity(pi, "tasks", event.newLeafId);
	});
	pi.on("session_shutdown", () => {
		started = false;
		enabled = false;
		idleSince = undefined;
		lastOfferedKey = undefined;
		activities.clear();
		unwatch?.();
		unwatch = undefined;
	});
	pi.on("agent_start", () => { idleSince = undefined; });
	pi.on("agent_settled", () => { idleSince = now(); });
	// Focus is unavailable to extensions, so the next real user input is the return signal.
	pi.on("input", (event, ctx) => {
		if (!enabled || event.source === "extension" || event.streamingBehavior) return;
		const since = idleSince;
		idleSince = undefined;
		if (since === undefined || now() - since < idleMs()) return;
		offer(ctx, "idle");
	});
}
