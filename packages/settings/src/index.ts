import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { plainLine, sessionGuard, settingsProviders } from "@nothankyouzzz/pi-kit/extension";
import { createPanel, groups, type Row, type View } from "./panel.ts";
import { shortcutPage } from "./shortcuts.ts";

export function discover(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
	const rows: Row[] = [];
	for (const source of settingsProviders(pi)) {
		try {
			const items = source.items(ctx);
			for (const item of items) rows.push({ ...item, category: source.category, source: source.id, id: source.id + "." + item.key });
		} catch {
			ctx.ui.notify("Could not read " + plainLine(source.id) + " preferences. Check the profile and reload.", "warning");
		}
	}
	return rows.sort((a, b) => groups.indexOf(a.category) - groups.indexOf(b.category) ||
		Number(b.source === b.category) - Number(a.source === a.category) ||
		Number(b.shortcut?.scope === "Editor") - Number(a.shortcut?.scope === "Editor") || a.source.localeCompare(b.source));
}

async function edit(row: Row, reset: boolean, ctx: ExtensionCommandContext, signal: AbortSignal, live: () => boolean) {
	function editable() {
		if (!live()) return false;
		if (!row.requiresIdle || ctx.isIdle()) return true;
		ctx.ui.notify(`Change ${row.label} when Pi is idle. The active tools are unchanged.`, "warning");
		return false;
	}
	if (!editable()) return;
	let value = row.value;
	if (row.values) {
		if (reset) {
			if (!row.fallback) return;
			value = row.fallback;
		} else {
			const labels = row.values.map(v => {
				const blocked = row.conflicts?.get(v.toLowerCase());
				return plainLine(v) + (v === row.value ? "  ✓" : "") + (v === row.fallback ? "  · default" : "")
					+ (blocked ? "  · taken: " + plainLine(blocked) : "");
			});
			const choice = await ctx.ui.select(row.label, labels, { signal });
			if (choice === undefined || !editable()) return;
			const index = labels.indexOf(choice);
			if (index < 0) return;
			value = row.values[index];
		}
		if (value === row.value) return;
		const blocked = row.conflicts?.get(value.toLowerCase());
		if (blocked) return ctx.ui.notify(`${value} is already used by ${plainLine(blocked)}. Shortcut unchanged.`, "warning");
	} else if (reset) return;
	const question = row.confirm?.(value);
	if (question && !await ctx.ui.confirm(row.label + ": " + plainLine(value) + "?", question, { signal })) return;
	if (editable()) await row.apply(value, ctx);
}

export default function settings(pi: ExtensionAPI) {
	if (isWorker()) return;
	let active: AbortSignal | undefined;
	const capture = sessionGuard(pi);
	const options = () => [...new Set([...groups, ...settingsProviders(pi).map(p => p.id)])];
	pi.registerCommand("prefs", {
		description: "Extension preferences · /prefs [context|workers|notifications|ui|shortcuts|plugin]",
		getArgumentCompletions(prefix) {
			const names = options();
			if (names.includes(prefix)) return null;
			const matches = names.filter(id => id.startsWith(prefix));
			return matches.length ? matches.map(value => ({ value, label: value })) : null;
		},
		async handler(args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) throw new Error("/prefs requires the interactive Pi TUI.");
			if (active && !active.aborted) return ctx.ui.notify("/prefs is already open.", "info");
			const guard = capture(ctx);
			if (!guard) return;
			const signal = guard.ioSignal;
			const live = () => guard.current() && !signal.aborted;
			active = signal;
			try {
				const arg = args.trim().toLowerCase() || "all";
				const view: View = { group: "all", query: "" };
				const shortcuts = shortcutPage();
				// Use the dialog stack throughout a busy visit so permissions can take focus.
				const overlay = ctx.isIdle();
				let first = true;
				while (live()) {
					const rows = discover(pi, ctx);
					if (!rows.length && arg !== "shortcuts") return ctx.ui.notify("No loaded extensions offer settings.", "info");
					shortcuts(rows, pi, live);
					if (first) {
						first = false;
						const source = rows.find(row => row.source === arg);
						const group = groups.find(name => name === arg);
						if (group) view.group = group;
						else if (source) { view.group = source.category; view.selected = source.id; }
						else return ctx.ui.notify("Usage: /prefs " + options().join(" | "), "warning");
					}
					let close!: () => void;
					const result = await ctx.ui.custom<{ row: Row; reset: boolean } | undefined>((tui, theme, keys, done) => {
						close = () => done(undefined);
						signal.addEventListener("abort", close, { once: true });
						return createPanel(rows, view, theme, keys, () => tui.terminal.rows - 2, done);
					}, { overlay, overlayOptions: { anchor: "center", width: 92, margin: 1 } })
						.finally(() => signal.removeEventListener("abort", close));
					if (!result || !live()) return;
					try { await edit(result.row, result.reset, ctx, signal, live); }
					catch { if (live()) ctx.ui.notify("Could not update " + result.row.label + ". Check the profile and reload.", "error"); }
				}
			} finally {
				if (active === signal) active = undefined;
			}
		},
	});
}
