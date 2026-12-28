import type { Theme } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, matchesKey, SettingsList, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import type { Category, Setting } from "@nothankyouzzz/pi-contracts/settings";
import { cell, panel, plainLine, settingsCategories, tabs } from "@nothankyouzzz/pi-kit/extension";

export const groups = ["all", ...settingsCategories] as const;
type Group = typeof groups[number];
const titles = { all: "All", context: "Context", workers: "Workers", notifications: "Notifications", ui: "Interface", shortcuts: "Shortcuts" };
export type Row = Setting & { category: Category; source: string; id: string; reference?: boolean; conflicts?: Map<string, string> };
export type View = { group: Group; query: string; selected?: string };

export function createPanel(rows: Row[], view: View, theme: Theme, keys: Pick<KeybindingsManager, "matches">,
	height: () => number, done: (result?: { row: Row; reset: boolean }) => void): Component {
	const search = new Input();
	search.setValue(view.query);
	const available = groups.filter(group => group === "all" || rows.some(row => row.category === group));
	if (!available.includes(view.group)) view.group = "all";
	let list: SettingsList;
	let reset = false;
	let closed = false;
	let size = 0;
	let count = 0, editable = 0;
	function close(result?: { row: Row; reset: boolean }) {
		if (!closed) { closed = true; done(result); }
	}
	function build() {
		size = Math.max(1, Math.min(14, height() - 11));
		const section = rows.filter(row => view.group === "all" ? !row.reference || !!view.query : row.category === view.group);
		const items = fuzzyFilter(section, view.query, row => [row.source, row.label, row.value].join(" "));
		count = items.length;
		editable = items.filter(row => row.shortcut).length;
		// Native selection and scrolling. Resolve choices outside the overlay:
		// a cancelled confirmation must never optimistically change the value.
		list = new SettingsList(items.map(row => ({
			id: row.id, label: cell(row.label, 35).trimEnd(),
			description: (row.shortcut ? "" : row.source + " · ") + row.description,
			currentValue: (row.conflicts?.has(row.value.toLowerCase()) ? "! " : "") + plainLine(row.value) +
				(row.shortcut && row.shortcut.active !== row.value ? " · reload" : ""),
			values: row.reference ? undefined : [plainLine(row.value)],
		})), size, {
			cursor: theme.fg("accent", "› "),
			label: (s, selected) => selected ? theme.bold(theme.fg("accent", s)) : s,
			value: (s, selected) => theme.fg(selected ? "accent" : "muted", s),
			description: s => theme.fg("muted", s), hint: s => theme.fg("dim", s),
		}, id => {
			const row = items.find(item => item.id === id);
			view.selected = id;
			if (row) close({ row, reset });
		}, () => close());
		if (view.selected) list.selectItem(view.selected);
	}
	build();
	return {
		invalidate() { search.invalidate(); list.invalidate(); },
		handleInput(data) {
			if (closed) return;
			const move = matchesKey(data, "tab") || matchesKey(data, "right") ? 1 :
				matchesKey(data, "shift+tab") || matchesKey(data, "left") ? -1 : 0;
			if (move) {
				view.group = available[(available.indexOf(view.group) + move + available.length) % available.length];
				view.selected = undefined;
				build();
			} else if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				if (!view.query || matchesKey(data, "ctrl+c")) return close();
				view.query = "";
				search.setValue("");
				build();
			} else if (matchesKey(data, "ctrl+r")) {
				reset = true;
				list.handleInput("\r");
				reset = false;
			} else if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.select.up") ||
				keys.matches(data, "tui.select.down") || matchesKey(data, "pageUp") || matchesKey(data, "pageDown") ||
				(data === " " && !view.query)) list.handleInput(data);
			else {
				if (data === "/" && !view.query) return;
				search.handleInput(data);
				if (view.query === search.getValue()) return;
				view.query = search.getValue();
				view.selected = undefined;
				build();
			}
		},
		handleMouse(event) {
			if (closed || event.y < 3) return;
			return list.handleMouse({ ...event, y: event.y - 3 });
		},
		render(width) {
			if (width < 1) return [];
			const h = Math.max(1, height());
			if (width < 32 || h < 10) return [cell("Widen /prefs · Esc close", width)];
			if (size !== Math.min(14, Math.max(1, h - 11))) build();
			const inner = width - 4;
			const header = inner < 67 ? titles[view.group] + " · Tab to switch" : tabs(theme, available.map(g => titles[g]), available.indexOf(view.group));
			const body = [header, theme.fg("dim", "Search  ") + (plainLine(view.query) || theme.fg("dim", "Type to filter…")),
				...(count ? list.render(inner).slice(0, -2) : [theme.fg("muted", "No matches · Esc clears the search")])];
			const title = view.group === "shortcuts" ? `Shortcuts · ${editable} editable · ${count} results` : `Extension preferences · ${count}`;
			return panel({ theme, width, title, body: body.slice(0, h - 3),
				hint: view.group === "shortcuts" ? "Type to find · Enter change · Ctrl+R reset · Esc back" :
					"Tab category   ↑↓ select   Enter change   Ctrl+R default   Esc back" });
		},
	};
}
