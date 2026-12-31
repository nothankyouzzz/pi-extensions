import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { createDesktopNotifier, type DesktopNoticeKind, type DesktopNotifierOptions } from "./desktop.ts";
import { createFocusTracker, type FocusTracker } from "./focus.ts";

export const desktopActions = ["on", "off", "test", "remove"];

function preference(file: string) {
	const value = file ? readPreferencesFile(file) : undefined;
	if (value === undefined) return false;
	if (!value || typeof value !== "object" || Object.keys(value).length !== 1 ||
		!("desktop" in value) || typeof value.desktop !== "boolean") throw new Error("Invalid activity preference.");
	return value.desktop;
}

/** Desktop alerts are opt-in. The command controls this agent profile; the
 * optional CLI flag enables just the current launch without writing preferences. */
export function desktopAlerts(options: DesktopNotifierOptions | undefined, write: (data: string) => void,
	file = join(getAgentDir(), "activity.json")) {
	const notifier = createDesktopNotifier(options);
	let focus: FocusTracker | undefined;
	let enabled = false;
	let busy = false;
	let generation = 0;

	function reset() {
		generation++;
		notifier.cancelPending();
	}

	function stop() {
		reset();
		enabled = false;
		focus?.dispose();
		focus = undefined;
	}

	function start(ctx: ExtensionContext, flag: boolean) {
		stop();
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		try { enabled = flag || preference(file); }
		catch { ctx.ui.notify("Desktop notifications off. Check activity.json in the Pi agent directory.", "warning"); }
		if (enabled && typeof ctx.ui.onTerminalInput === "function") focus = createFocusTracker({ ui: ctx.ui, write });
	}

	function notify(kind: Exclude<DesktopNoticeKind, "test">, alreadyRang = false, allowFocused = false, generic = false) {
		const state = focus?.state;
		if (!enabled || (!allowFocused && state === "focused")) return;
		const token = generation;
		// Tabs share a window. Only use Windows as a fallback when the
		// terminal has not told us which tab or pane has focus.
		void notifier.notify(kind, { allowFocused: allowFocused || state === "unfocused", generic }).then(status => {
			if (token !== generation || alreadyRang || status === "sent" || status === "skipped") return;
			write("\x07");
		});
	}

	async function command(action: string, ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			if (ctx.hasUI) ctx.ui.notify("Desktop notifications require the interactive Pi TUI.", "warning");
			return;
		}
		const say = (text: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(text, level);
		if (!action) return say(`Desktop notifications: ${enabled ? "on" : "off"} · /activity desktop on|off|test|remove`);
		if (!desktopActions.includes(action)) return say("Usage: /activity desktop on|off|test|remove", "warning");
		if (busy) return say("Another desktop notification change is in progress.", "warning");
		let token = generation;
		busy = true;
		try {
			if (action === "test") {
				if (!enabled) return say("Enable notifications with /activity desktop on first.", "warning");
				const result = await notifier.notify("test");
				if (token !== generation) return;
				if (result === "sent") return say("Sent a test to Windows. Check Pi in Notification Center.");
				return say(`Test ${result}. Check Windows notifications for Pi.`, "warning");
			}
			const saved = preference(file); // Never overwrite malformed preferences.
			if (action === "on") {
				const installed = await notifier.configure("install");
				if (token !== generation) return;
				if (!installed) return say("Cannot register Pi notifications. Check Windows PowerShell or WSL interop.", "error");
				if (!saved) writePreferencesFile(file, { desktop: true });
				start(ctx, true);
				return say("Desktop notifications on · /activity desktop test");
			}
			if (action === "remove" && !await ctx.ui.confirm("Remove Pi notifications?",
				"Disable alerts and remove the Pi.Activity identity and icon for this Windows user. Other Pi profiles may share it.")) return;
			if (token !== generation) return;
			if (saved) writePreferencesFile(file, { desktop: false });
			stop();
			if (action === "off") return say("Desktop notifications off.");
			token = generation;
			const removed = await notifier.configure("remove");
			if (token !== generation) return;
			if (!removed) return say("Notifications off. Could not safely remove the Windows identity.", "warning");
			say("Pi desktop notifications and identity removed.");
		} catch {
			if (token === generation) say("Could not change notifications. Check activity.json in the Pi agent directory.", "error");
		} finally { busy = false; }
	}
	return { start, reset, stop, notify, command, enabled: () => enabled };
}
