import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { onBranchChange, offerSettings, toggle, showError } from "@nothankyouzzz/pi-kit/extension";
import { editLayout } from "./editor.ts";
import { defaults, LAYOUT_NAME, parseSettings, presets, type Settings } from "./layout.ts";
import { render } from "./render.ts";
import { makeSource } from "./values.ts";

const commands = ["on", "off", "reload", "reset", "list", "save", "load", "delete", ...Object.keys(presets)];
const named = new Set(["save", "load", "delete"]);
const usage = "/statusline [" + commands.join("|") + "|<name>]";

export default function statusline(pi: ExtensionAPI) {
	const path = join(getAgentDir(), "statusline.json");
	const load = () => parseSettings(readPreferencesFile(path));
	const layoutNames = () => {
		try { return Object.keys(load().layouts).sort(); } catch { return []; }
	};
	let settings = defaults();
	let epoch = 0;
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

	pi.on("session_start", (_, ctx) => {
		epoch++;
		if (ctx.mode !== "tui" || isWorker()) return;
		try { settings = load(); }
		catch { ctx.ui.notify("Could not load statusline.json. Run /statusline reload to inspect it.", "error"); }
		apply(ctx);
	});
	pi.on("model_select", () => footer?.refresh());
	onBranchChange(pi, () => { epoch++; footer?.refresh(); });
	pi.on("session_info_changed", () => footer?.refresh());
	pi.on("thinking_level_select", () => footer?.refresh());
	pi.on("session_shutdown", (_, ctx) => {
		epoch++;
		if (footer) ctx.ui.setFooter(undefined);
	});

	offerSettings(pi, { id: "statusline", category: "ui", items() {
		const match = Object.keys(presets).find(key => JSON.stringify(presets[key]) === JSON.stringify(settings.lines));
		return [
			toggle("enabled", "Custom statusline", "Replace the native footer using the current layout.", settings.enabled, true,
				(on, ctx) => command.handler(on ? "on" : "off", ctx)),
			{
				key: "preset", label: "Statusline preset", description: "Apply a built-in or saved layout and enable the footer.",
				value: match ?? "Custom", values: [...Object.keys(presets), ...layoutNames().map(name => "load " + name)],
				fallback: "balanced", apply: (value, ctx) => command.handler(value, ctx),
			},
			{ key: "editor", label: "Edit statusline", description: "Open the live layout editor. Enter saves; Esc cancels.",
				value: "Open ›", apply: (_, ctx) => command.handler("", ctx) },
		];
	} });
	const command = {
		description: "Preview and arrange footer components (/statusline [on|off|reload|reset|list|save|load|delete|preset])",
		getArgumentCompletions(prefix: string) {
			const lower = prefix.toLowerCase();
			const trimmed = lower.trim();
			if (!trimmed) return commands.map(value => ({ value, label: value }));
			const verb = trimmed.split(/\s+/, 1)[0]!;
			if (named.has(verb)) {
				if (verb === "save" || !/\s/.test(lower)) return null;
				const rest = lower.slice(lower.indexOf(verb) + verb.length).trim();
				const names = layoutNames();
				if (rest && names.includes(rest)) return null;
				const matches = names.filter(name => name.startsWith(rest));
				return matches.length ? matches.map(name => ({ value: `${verb} ${name}`, label: name })) : null;
			}
			// An exact match must submit on Enter, not consume the key for completion.
			if (commands.includes(trimmed)) return null;
			const matches = commands.filter(c => c.startsWith(trimmed));
			return matches.length ? matches.map(value => ({ value, label: value })) : null;
		},
		async handler(args: string, ctx: ExtensionCommandContext) {
			const token = epoch;
			if (ctx.mode !== "tui" || !ctx.hasUI || isWorker()) throw new Error("/statusline requires interactive Pi.");
			const raw = args.trim().toLowerCase();
			const parts = raw ? raw.split(/\s+/) : [];
			const action = parts[0] ?? "";
			const name = parts.slice(1).join(" ");
			if (action && !commands.includes(action)) {
				ctx.ui.notify("Usage: " + usage, "warning");
				return;
			}
			if (named.has(action)) {
				if (parts.length !== 2 || !LAYOUT_NAME.test(name)) {
					ctx.ui.notify(`Usage: /statusline ${action} <name> (lowercase letters, digits, . _ -)`, "warning");
					return;
				}
			} else if (parts.length > 1) {
				ctx.ui.notify("Usage: " + usage, "warning");
				return;
			}
			try {
				const current = load();
				let next: Settings;
				let message: string | undefined;
				if (!action) {
					// Pi exposes branch and status data only through a footer factory.
					// When disabled, mount temporarily for the editor and undo on cancel.
					if (!footer) install(ctx);
					const layout = await editLayout(ctx, current, footer!.snapshot);
					if (!layout || token !== epoch || ctx.signal?.aborted) return;
					if (JSON.stringify(load()) !== JSON.stringify(current)) {
						return ctx.ui.notify("Settings changed while editing. Run /statusline again.", "warning");
					}
					next = { enabled: true, ...layout, layouts: current.layouts };
				} else if (action === "list") {
					const names = Object.keys(current.layouts).sort();
					ctx.ui.notify(names.length ? `Saved layouts: ${names.join(", ")}` : "No saved layouts.", "info");
					return;
				} else if (action === "save") {
					if (current.layouts[name]) {
						ctx.ui.notify(`Layout "${name}" already exists. Delete it first.`, "warning");
						return;
					}
					next = {
						...current,
						layouts: { ...current.layouts, [name]: { lines: structuredClone(current.lines), separator: current.separator } },
					};
					message = `Saved layout "${name}"`;
				} else if (action === "load") {
					const saved = current.layouts[name];
					if (!saved) {
						ctx.ui.notify(`No saved layout named "${name}".`, "warning");
						return;
					}
					next = { ...current, enabled: true, lines: structuredClone(saved.lines), separator: saved.separator };
					message = `Loaded layout "${name}"`;
				} else if (action === "delete") {
					if (!current.layouts[name]) {
						ctx.ui.notify(`No saved layout named "${name}".`, "warning");
						return;
					}
					const layouts = { ...current.layouts };
					delete layouts[name];
					next = { ...current, layouts };
					message = `Deleted layout "${name}"`;
				} else if (action === "on" || action === "off") next = { ...current, enabled: action === "on" };
				else if (action === "reload") next = current;
				else if (action === "reset") next = { ...defaults(), layouts: current.layouts };
				else next = { ...current, enabled: true, lines: structuredClone(presets[action]) };

				if (action !== "reload") writePreferencesFile(path, next);
				settings = next;
				ctx.ui.notify(message ?? (settings.enabled ? "Statusline updated" : "Pi footer restored"), "info");
			} catch (error) {
				await showError(ctx, { title: "Statusline unchanged", summary: "Could not read or save statusline.json.",
					recovery: "Check the layout and file permissions, then run /statusline reload.", error });
			} finally {
				if (epoch === token) apply(ctx);
			}
		},
	};
	pi.registerCommand("statusline", command);
}
