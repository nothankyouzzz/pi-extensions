import { registerSearch } from "./search.ts";
import { registerRecap } from "./recap.ts";
import { registerSessions } from "./sessions.ts";
import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { selectionPicker } from "@nothankyouzzz/pi-contracts/selection";
import { offerHistory } from "@nothankyouzzz/pi-contracts/history";
import { askSideQuestion } from "@nothankyouzzz/pi-contracts/side";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { createBrowser, historyKeys, type BrowserComponent, type BrowserResult } from "./browser.ts";
import { BOOKMARK_ENTRY, appendQuote, indexBranch, quoteEntry } from "./history.ts";
import { clipText, sanitizeLine } from "./text.ts";
import { registerContextTools, textReport } from "./tools.ts";

function output(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(`${message}\n`);
	else process.stderr.write(`${message}\n`); // Leave protocol output alone.
}

export default function history(pi: ExtensionAPI) {
	// Workers never receive interactive commands or tools from this package.
	if (isWorker()) return;

	const bindings = historyKeys.register(pi);
	let active: BrowserComponent | undefined;
	const closeActive = () => {
		const current = active;
		active = undefined;
		current?.close();
	};
	pi.on("session_shutdown", closeActive);
	// A branch switch makes an open snapshot stale. Tools always read fresh.
	pi.on("session_tree", closeActive);

	registerContextTools(pi);
	registerSearch(pi);
	registerRecap(pi);
	registerSessions(pi);

	async function browse(ctx: ExtensionCommandContext, args: string, entryId?: string) {
		if (active) return output(ctx, "A history browser is already open.", "warning");
		const query = sanitizeLine(args).trim();
		const index = indexBranch(ctx.sessionManager.getBranch());
		if (entryId && !index.byId.has(entryId)) return output(ctx, "No visible source on this branch.", "warning");
		if (ctx.mode !== "tui" || !ctx.hasUI) return output(ctx, textReport(index, query));
		const picker = selectionPicker(pi);
		let opened: BrowserComponent | undefined;
		try {
			const result = await ctx.ui.custom<BrowserResult | undefined>((tui, theme, keys, done) => {
				const component = createBrowser(index, {
					bindings: bindings(),
					theme, keys,
					initialQuery: query, initialId: entryId, canSelect: !!picker,
					height: () => Math.max(1, tui.terminal.rows - 2),
					redraw: () => tui.requestRender(),
					close: value => {
						if (active === component) active = undefined;
						done(value);
					},
					copy: copyToClipboard,
					bookmark: (id, bookmarked) => pi.appendEntry(BOOKMARK_ENTRY, { id, bookmarked }),
				});
				opened = component;
				active = component;
				return component;
			}, { overlay: true, overlayOptions: () => ({ width: 100, margin: 1 }) });
			if (result?.action === "select") {
				const { text, role, id, truncated } = result.entry;
				await picker?.(ctx, { text, label: `History · ${role} #${id}${truncated ? " (partial)" : ""}` });
			} else if (result?.action === "ask") {
				const quote = clipText(quoteEntry(result.entry), 8000);
				const prompt = quote.text + (quote.truncated ? "…" : "") + "\n\nExplain this part of the conversation.";
				if (!await askSideQuestion(pi, ctx, prompt)) {
					const draft = ctx.ui.getEditorText();
					ctx.ui.setEditorText(draft ? draft + "\n\n" + prompt : prompt);
				}
			} else if (result?.action === "insert") {
				// Add to the existing main draft only; never send or replace it.
				const draft = ctx.ui.getEditorText();
				ctx.ui.setEditorText(appendQuote(draft, result.entry));
			}
		} finally {
			if (active === opened) active = undefined;
		}
	}

	offerHistory(pi, (ctx, id) => browse(ctx, "", id));
	pi.registerCommand("history", {
		description: "Search the active conversation and recall messages (/history [literal query])",
		handler: (args, ctx) => browse(ctx, args),
	});
}
