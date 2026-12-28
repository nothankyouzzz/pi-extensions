import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { editLayout } from "./editor.ts";
import { defaults, parseSettings, presets, type Settings } from "./layout.ts";
import { render } from "./render.ts";
import { makeSource } from "./values.ts";

const commands = ["on", "off", "reload", "reset", ...Object.keys(presets)];

export default function statusline(pi: ExtensionAPI) {
	const path = join(getAgentDir(), "statusline.json");
	const load = () => parseSettings(readPreferencesFile(path));
	let settings = defaults();
	let footer: { snapshot: ReturnType<typeof makeSource>; refresh: () => void } | undefined;

	function install(ctx: ExtensionContext) {
		ctx.ui.setFooter((tui, _theme, data) => {
			const snapshot = makeSource(pi, ctx, data);
			const refresh = () => tui.requestRender();
			const unsubscribe = data.onBranchChange(refresh);
			footer = { snapshot, refresh };
			return {
				render: width => render(settings, snapshot(), ctx.ui.theme, width),
				invalidate() {},
				dispose() {
					unsubscribe();
					if (footer?.snapshot === snapshot) footer = undefined;
				},
			};
		});
	}

	function apply(ctx: ExtensionContext) {
		if (!settings.enabled) {
			if (footer) ctx.ui.setFooter(undefined);
		} else if (footer) footer.refresh();
		else install(ctx);
	}

	function report(ctx: ExtensionContext, error: unknown) {
		ctx.ui.notify(`${path}: ${error instanceof Error ? error.message : String(error)}`, "error");
	}

	pi.on("session_start", (_, ctx) => {
		if (ctx.mode !== "tui" || isWorker()) return;
		try { settings = load(); } catch (error) { report(ctx, error); }
		apply(ctx);
	});
	pi.on("model_select", () => footer?.refresh());
	pi.on("session_tree", () => footer?.refresh());
	pi.on("session_info_changed", () => footer?.refresh());
	pi.on("thinking_level_select", () => footer?.refresh());
	pi.on("session_shutdown", (_, ctx) => {
		if (footer) ctx.ui.setFooter(undefined);
	});

	pi.registerCommand("statusline", {
		description: "Preview and arrange footer components (/statusline [on|off|reload|reset|preset])",
		getArgumentCompletions(prefix) {
			// An exact match must submit on Enter, not consume the key for completion.
			if (commands.includes(prefix)) return null;
			const matches = commands.filter(c => c.startsWith(prefix));
			return matches.length ? matches.map(value => ({ value, label: value })) : null;
		},
		async handler(args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI || isWorker()) throw new Error("/statusline requires interactive Pi.");
			const action = args.trim().toLowerCase();
			if (action && !commands.includes(action)) {
				ctx.ui.notify("Usage: /statusline [" + commands.join("|") + "]", "warning");
				return;
			}
			try {
				const current = load();
				let next: Settings;
				if (!action) {
					// Pi exposes branch and status data only through a footer factory.
					// When disabled, mount temporarily for the editor and undo on cancel.
					if (!footer) install(ctx);
					const layout = await editLayout(ctx, current, footer!.snapshot);
					if (!layout) return;
					if (JSON.stringify(load()) !== JSON.stringify(current)) {
						throw new Error("Settings changed while editing. Run /statusline again.");
					}
					next = { enabled: true, ...layout };
				} else if (action === "on" || action === "off") next = { ...current, enabled: action === "on" };
				else if (action === "reload") next = current;
				else if (action === "reset") next = defaults();
				else next = { ...current, enabled: true, lines: presets[action] };

				if (action !== "reload") writePreferencesFile(path, next);
				settings = next;
				ctx.ui.notify(settings.enabled ? "Statusline updated" : "Pi footer restored", "info");
			} catch (error) {
				report(ctx, error);
			} finally {
				apply(ctx);
			}
		},
	});
}
