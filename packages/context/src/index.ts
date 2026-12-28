import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { openHistory } from "@nothankyouzzz/pi-contracts/history";
import { registerContinuity } from "./continuity.ts";
import { inspect } from "./inspect.ts";
import { createPanel, panelHeight } from "./panel.ts";
import { pages, textReport } from "./report.ts";

function showText(ctx: ExtensionCommandContext, message: string) {
	if (ctx.hasUI) ctx.ui.notify(message, "info");
	else if (ctx.mode === "print") process.stdout.write(`${message}\n`);
	else process.stderr.write(`${message}\n`); // Leave protocol output alone.
}

export default function context(pi: ExtensionAPI) {
	const assist = registerContinuity(pi);
	registerInspector(pi, assist);
}

export function registerInspector(pi: ExtensionAPI, assist?: ReturnType<typeof registerContinuity>) {
	const choices = ["messages", "tools", "heaviest", "text", ...(assist ? ["auto", "auto on", "auto off"] : [])];
	pi.registerCommand("context", {
		description: "Inspect context space and estimated contributions (/context [messages|tools|heaviest|text|auto])",
		getArgumentCompletions(prefix) {
			if (choices.includes(prefix)) return null;
			const matches = choices.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
			return matches.length ? matches : null;
		},
		async handler(args, ctx) {
			const arg = args.trim().toLowerCase();
			if (assist && /^auto(?:\s|$)/.test(arg)) return showText(ctx, await assist(arg, ctx));
			const page = !arg || arg === "text" ? "Overview" : pages.find(name => name.toLowerCase() === arg);
			if (!page) return showText(ctx, "Usage: /context " + choices.join(" | "));
			const snapshot = inspect(pi, ctx);
			if (ctx.mode !== "tui" || !ctx.hasUI || arg === "text") return showText(ctx, textReport(snapshot, page));
			// Keep the tab bar still when switching to a shorter report.
			let rows: () => number = () => panelHeight;
			await ctx.ui.custom<void>((tui, theme, keys, done) => {
				rows = () => tui.terminal.rows;
				return createPanel(snapshot, page, {
					theme, keys, close: done, copy: copyToClipboard,
					openSource: entryId => openHistory(pi, ctx, entryId),
					notify: (message, level = "info") => ctx.ui.notify(message, level),
					height: () => Math.max(1, rows() - 2),
					redraw: () => tui.requestRender(),
				});
			}, { overlay: true, overlayOptions: () => ({
				width: 90, margin: 1, row: Math.max(1, Math.floor((rows() - panelHeight) / 2)),
			}) });
		},
	});
}
