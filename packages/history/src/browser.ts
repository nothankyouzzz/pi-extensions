import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
	type Component,
	type KeybindingsManager,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cell, defineShortcuts, navStep, panel, plainLine, tabs, viewport } from "@nothankyouzzz/pi-kit/extension";
import {
	countHistory,
	filterHistory,
	roleLabel,
	searchableText,
	type HistoryEntry,
	type HistoryIndex,
} from "./history.ts";
import { excerpt, formatTime, normalizeQuery, sanitizeLine } from "./text.ts";

export type HistoryFilter = "all" | "user" | "assistant" | "bookmarked";
export const FILTERS: readonly HistoryFilter[] = ["all", "user", "assistant", "bookmarked"];

export interface BrowserResult {
	action: "insert" | "ask" | "select";
	entry: HistoryEntry;
}

export const historyKeys = defineShortcuts("history", "History", {
	ask: ["Alt+A", "Ask about message", "Prefill a BTW question or the main draft. In a preview, ? also works."],
	copy: ["Alt+C", "Copy message", "Copy selected visible text to the clipboard."],
	insert: ["Alt+I", "Quote message", "Append a quote to the main draft without sending. Ctrl+Enter also works."],
});

export interface BrowserControls {
	bindings?: typeof historyKeys.defaults;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(result?: BrowserResult): void;
	copy(text: string): Promise<void>;
	bookmark(id: string, bookmarked: boolean): void;
	initialQuery?: string;
	initialId?: string;
	canSelect?: boolean;
}

export type BrowserComponent = Component & {
	focused: boolean;
	close(): void;
	dispose(): void;
};

function clamp(value: number, min: number, max: number) {
	return Math.max(min, Math.min(max, value));
}

function listAction(data: string, keys: Pick<KeybindingsManager, "matches">): "up" | "down" | "pageUp" | "pageDown" | undefined {
	for (const action of ["up", "down", "pageUp", "pageDown"] as const) {
		if (keys.matches(data, `tui.select.${action}`)) return action;
	}
	if (matchesKey(data, "up")) return "up";
	if (matchesKey(data, "down")) return "down";
	if (matchesKey(data, "pageUp")) return "pageUp";
	if (matchesKey(data, "pageDown")) return "pageDown";
	return undefined;
}

function filterLabel(filter: HistoryFilter, counts: ReturnType<typeof countHistory>, width: number) {
	const full = filter === "all" ? `All ${counts.all}`
		: filter === "user" ? `User ${counts.user}`
		: filter === "assistant" ? (width >= 44 ? `Assistant ${counts.assistant}` : `Asst ${counts.assistant}`)
		: (width >= 64 ? `Bookmarked ${counts.bookmarked}` : width >= 44 ? `Starred ${counts.bookmarked}` : `★ ${counts.bookmarked}`);
	if (width < 28) {
		const short = filter === "all" ? `A${counts.all}` : filter === "user" ? `U${counts.user}`
			: filter === "assistant" ? `S${counts.assistant}` : `★${counts.bookmarked}`;
		return short;
	}
	return full;
}

export function createBrowser(index: HistoryIndex, controls: BrowserControls): BrowserComponent {
	const { theme, keys, bindings = historyKeys.defaults } = controls;
	const bookmarks = new Set(index.bookmarks);
	const input = new Input({
		prompt: "Search ",
		placeholder: "Filter user and assistant messages…",
		placeholderStyle: text => theme.fg("dim", text),
	});
	const initial = controls.initialQuery ?? "";
	if (initial) input.setValue(sanitizeLine(initial));

	let focused = false;
	let filter: HistoryFilter = "all";
	let query = "";
	let counts = { all: 0, user: 0, assistant: 0, bookmarked: 0 };
	let filtered: HistoryEntry[] = [];
	let selected = 0;
	let notice = "";
	let copying = false;
	let closed = false;
	let expanded = false;
	let previewOffset: number | undefined;
	let listPage = 1;
	let previewPage = 1;
	let previewCache: { key: string; lines: string[]; matchLine: number } | undefined;
	let listHit: { top: number; count: number; start: number } | undefined;

	function selectedEntry(): HistoryEntry | undefined {
		return filtered[selected];
	}

	function rebuild(resetSelection: boolean) {
		listHit = undefined;
		query = sanitizeLine(input.getValue());
		counts = countHistory(index, query, bookmarks);
		const role = filter === "user" || filter === "assistant" ? filter : "all";
		filtered = filterHistory(index, {
			query,
			role,
			bookmarked: filter === "bookmarked",
			bookmarks,
		}, bookmarks);
		if (resetSelection) {
			selected = 0;
			previewOffset = undefined;
		} else {
			selected = filtered.length ? clamp(selected, 0, filtered.length - 1) : 0;
		}
	}

	rebuild(true);
	if (controls.initialId) {
		const match = filtered.findIndex(entry => entry.id === controls.initialId);
		if (match >= 0) { selected = match; expanded = true; }
	}

	function refresh() {
		if (!closed) controls.redraw();
	}

	function finish(result?: BrowserResult) {
		if (closed) return;
		closed = true;
		controls.close(result);
	}

	function updateQuery() {
		const raw = input.getValue();
		const clean = sanitizeLine(raw);
		if (clean !== raw) input.setValue(clean);
		const changed = clean !== query;
		query = clean;
		if (!changed) return;
		// Recompute results once per edit, never per redraw or scroll.
		rebuild(true);
		notice = "";
	}

	function setFilter(next: HistoryFilter) {
		if (next === filter) return;
		filter = next;
		expanded = false;
		previewOffset = undefined;
		notice = "";
		rebuild(true);
	}

	function moveSelection(delta: number) {
		if (!filtered.length || !delta) return;
		const next = clamp(selected + delta, 0, filtered.length - 1);
		if (next === selected) return;
		selected = next;
		previewOffset = undefined;
		notice = "";
		refresh();
	}

	function scrollPreview(delta: number) {
		if (!selectedEntry()) return;
		const current = previewOffset ?? 0;
		const max = Math.max(0, (previewCache?.lines.length ?? 0) - previewPage);
		previewOffset = clamp(current + delta, 0, max);
		notice = "";
		refresh();
	}

	async function copySelected() {
		const entry = selectedEntry();
		if (!entry || copying) return;
		copying = true;
		notice = "";
		refresh();
		try {
			await controls.copy(entry.text);
			notice = plainLine("Copied message");
		} catch {
			notice = plainLine(`Copy failed · ${bindings.insert.label} inserts into the draft`);
		} finally {
			copying = false;
			if (!closed) refresh();
		}
	}

	function toggleBookmark() {
		const entry = selectedEntry();
		if (!entry) return;
		const next = !bookmarks.has(entry.id);
		try {
			controls.bookmark(entry.id, next);
		} catch {
			notice = "Bookmark not saved";
			refresh();
			return;
		}
		if (next) bookmarks.add(entry.id);
		else bookmarks.delete(entry.id);
		rebuild(false);
		notice = next ? "Bookmarked" : "Bookmark removed";
		refresh();
	}

	function insertSelected(action: BrowserResult["action"] = "insert") {
		const entry = selectedEntry();
		if (!entry) return;
		finish({ action, entry });
	}

	function previewLinesFor(entry: HistoryEntry, width: number, full: boolean) {
		const needle = normalizeQuery(query);
		const key = `${entry.id}\u0000${width}\u0000${full ? "full" : "snippet"}\u0000${needle}`;
		if (previewCache?.key === key) return previewCache;
		let text = entry.text;
		if (!full) {
			const match = needle ? searchableText(entry).indexOf(needle) : -1;
			if (match >= 0) {
				const before = Math.max(80, width);
				const after = Math.max(240, width * 4);
				const start = Math.max(0, match - before);
				const end = Math.min(entry.text.length, match + after);
				text = (start > 0 ? "… " : "") + entry.text.slice(start, end) + (end < entry.text.length ? " …" : "");
			} else {
				const end = Math.min(entry.text.length, Math.max(480, width * 8));
				text = entry.text.slice(0, end) + (end < entry.text.length ? " …" : "");
			}
		}
		const lines = wrapTextWithAnsi(text, Math.max(1, width)).map(line => plainLine(line));
		const matchLine = needle ? lines.findIndex(line => line.toLowerCase().includes(needle)) : 0;
		previewCache = { key, lines, matchLine: Math.max(0, matchLine) };
		return previewCache;
	}

	function previewHeader(entry: HistoryEntry, width: number) {
		const parts = [roleLabel(entry.role)];
		const time = formatTime(entry.timestamp);
		if (time && width >= 34) parts.push(time);
		if (bookmarks.has(entry.id)) parts.push("★");
		if (entry.truncated) parts.push("truncated");
		if (width >= 60) parts.push("#" + plainLine(entry.id));
		return theme.fg("accent", parts[0]) + theme.fg("muted", parts.length > 1 ? " · " + parts.slice(1).join(" · ") : "");
	}

	function rowLine(entry: HistoryEntry, active: boolean, width: number) {
		const star = bookmarks.has(entry.id) ? "★" : " ";
		const cursor = active ? "› " : "  ";
		const snippet = excerpt(entry.text, query, Math.max(80, width));
		const prefixStyle = theme.fg(active ? "accent" : "dim", cursor);
		const starStyle = theme.fg(bookmarks.has(entry.id) ? "accent" : "dim", star);
		if (width >= 58) {
			const role = roleLabel(entry.role);
			const time = formatTime(entry.timestamp);
			const prefix = prefixStyle + starStyle + " ";
			const roleCell = theme.fg(active ? "accent" : entry.role === "user" ? "accent" : "success", cell(role, 9));
			const timeCell = theme.fg("muted", cell(time, 16));
			const textWidth = Math.max(1, width - 2 - 1 - 1 - 9 - 1 - 16 - 1);
			return prefix + roleCell + " " + timeCell + " " + theme.fg("text", cell(snippet, textWidth));
		}
		if (width >= 24) {
			const role = entry.role === "user" ? "U" : "A";
			const prefix = prefixStyle + starStyle + " ";
			const roleCell = theme.fg(entry.role === "user" ? "accent" : "success", role);
			return prefix + roleCell + " " + theme.fg("text", cell(snippet, Math.max(1, width - 6)));
		}
		const lead = width >= 12 ? prefixStyle + starStyle + " " : "";
		return lead + theme.fg("text", cell(snippet, Math.max(1, width - (lead ? 4 : 0))));
	}

	function tabsLine(width: number) {
		const names = FILTERS.map((item, i) => filterLabel(item, counts, width));
		const labels = names.map((name, i) => (i === FILTERS.indexOf(filter) ? `[${name}]` : name));
		return tabs(theme, labels, FILTERS.indexOf(filter));
	}

	function emptyLine(width: number) {
		if (!index.entries.length) return "No user or assistant messages on this branch yet.";
		if (!filtered.length) {
			const needle = previewSafe(query);
			if (filter === "bookmarked" && !counts.bookmarked) {
				return "No bookmarked messages. Press Ctrl+B on a message to bookmark it.";
			}
			if (needle) return `No matches for "${needle}" in this filter.`;
			return "No messages in this filter.";
		}
		return "";
	}

	function previewSafe(text: string) {
		return plainLine(text).replace(/"/g, "'");
	}

	function hintText(width: number) {
		if (notice) return notice;
		if (expanded && controls.canSelect && width >= 60) return `↑↓ scroll  s select lines  ? ask  ${bindings.copy.label} copy  ${bindings.insert.label} insert  Esc back`;
		if (expanded) return width >= 70
			? `↑↓ scroll   ? ask   ${bindings.copy.label} copy   ${bindings.insert.label} insert   Ctrl+B star   Esc back`
			: width >= 42 ? `↑↓ scroll  ? ask  ${bindings.insert.label} insert  Esc back` : "↑↓  ? ask  Esc back";
		if (width >= 88) return `↑↓ select   Tab filter   Enter preview   ${bindings.ask.label} ask   ${bindings.copy.label} copy   ${bindings.insert.label} insert   Ctrl+B ★`;
		return width >= 54 ? `↑↓  Tab filter  Enter preview  ${bindings.ask.label} ask  Ctrl+B ★  Esc` :
			width >= 34 ? `↑↓ Tab Enter ${bindings.ask.label} Ctrl+B Esc` : "↑↓ Tab Enter Esc";
	}

	function bodyLayout(width: number, capacity: number) {
		const body: string[] = [];
		let previewRows = 0;
		let listRows = 0;
		listHit = undefined;
		if (capacity < 1) return { body, previewRows, listRows };
		body.push(input.render(width)[0] ?? "");
		if (capacity === 1) return { body, previewRows, listRows };

		const entry = selectedEntry();
		if (expanded && entry) {
			body.push(previewHeader(entry, width));
			previewRows = Math.max(0, capacity - 2);
			if (previewRows) {
				const cache = previewLinesFor(entry, width, true);
				previewPage = previewRows;
				const max = Math.max(0, cache.lines.length - previewRows);
				previewOffset = clamp(previewOffset ?? cache.matchLine, 0, max);
				body.push(...cache.lines.slice(previewOffset, previewOffset + previewRows));
			}
		} else {
			body.push(tabsLine(width));
			if (!entry) {
				if (capacity > 2) body.push(theme.fg("muted", emptyLine(width)));
				return { body, previewRows, listRows };
			}
			previewRows = capacity >= 11 ? 4 : capacity >= 7 ? 2 : 0;
			listRows = Math.max(0, capacity - body.length - (previewRows ? previewRows + 1 : 0));
			if (listRows) {
				const view = viewport(filtered.length, selected - Math.floor(listRows / 2), listRows);
				listPage = listRows;
				listHit = { top: body.length, count: view.end - view.start, start: view.start };
				for (let i = view.start; i < view.end; i++) body.push(rowLine(filtered[i], i === selected, width));
			}
			if (previewRows) {
				body.push(theme.fg("borderMuted", "─".repeat(width)), previewHeader(entry, width));
				// Pi centers the overlay by its rendered height. Reserve only the
				// preview's text rows so changing selection never shifts the list.
				const { lines } = previewLinesFor(entry, width, false);
				for (let i = 0; i < previewRows - 1; i++) body.push(lines[i] ?? "");
			}
		}
		return { body, previewRows, listRows };
	}

	function titleText(width: number, listRows: number) {
		if (expanded) return `History · Preview · ${filtered.length ? selected + 1 : 0}/${filtered.length}`;
		const noun = filtered.length === 1 ? "match" : "matches";
		const range = filtered.length > listRows && listRows > 0
			? ` · ${viewport(filtered.length, selected - Math.floor(listRows / 2), listRows).start + 1}–${Math.min(filtered.length, viewport(filtered.length, selected - Math.floor(listRows / 2), listRows).end)}/${filtered.length}`
			: "";
		const label = filter === "all" ? "" : ` · ${filter === "bookmarked" ? "Bookmarked" : filter === "user" ? "User" : "Assistant"}`;
		if (width < 34) return `History · ${filtered.length}${range}`;
		return `History${label} · ${filtered.length} ${noun}${range}`;
	}

	let componentFramed = false;
	const component: BrowserComponent = {
		get focused() { return focused; },
		set focused(value: boolean) { focused = value; },
		invalidate() {
			previewCache = undefined;
			input.invalidate();
		},
		dispose() {
			closed = true;
			previewCache = undefined;
		},
		close() {
			finish(undefined);
		},
		handleInput(data: string) {
			if (closed) return;
			notice = "";
			const nav = listAction(data, keys);
			if (matchesKey(data, "ctrl+c")) return finish(undefined);
			if (matchesKey(data, "escape")) {
				if (expanded) {
					expanded = false;
					previewOffset = undefined;
					previewCache = undefined;
					refresh();
					return;
				}
				return finish(undefined);
			}
			if (expanded && controls.canSelect && matchesKey(data, "s")) return insertSelected("select");
			if (matchesKey(data, bindings.ask.key) || (expanded && matchesKey(data, "?"))) return insertSelected("ask");
			if (matchesKey(data, "ctrl+enter") || matchesKey(data, bindings.insert.key)) return insertSelected();
			if (matchesKey(data, bindings.copy.key)) {
				void copySelected();
				return;
			}
			if (matchesKey(data, "ctrl+b")) {
				toggleBookmark();
				return;
			}
			if (matchesKey(data, "tab") || keys.matches(data, "tui.input.tab") || matchesKey(data, "shift+tab")) {
				const direction = matchesKey(data, "shift+tab") ? -1 : 1;
				const next = FILTERS[(FILTERS.indexOf(filter) + direction + FILTERS.length) % FILTERS.length];
				setFilter(next);
				refresh();
				return;
			}
			if (matchesKey(data, "enter")) {
				if (!filtered.length) return;
				expanded = !expanded;
				previewOffset = undefined;
				previewCache = undefined;
				notice = "";
				refresh();
				return;
			}
			if (nav) {
				if (expanded) scrollPreview(navStep(nav, previewPage));
				else moveSelection(navStep(nav, listPage));
				return;
			}
			// Everything else edits the focused search field.
			input.handleInput(data);
			updateQuery();
			refresh();
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed) return;
			if (event.type === "wheel" && event.wheelDelta) {
				const delta = Math.trunc(event.wheelDelta);
				if (expanded) scrollPreview(delta);
				else moveSelection(delta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left" || !listHit || expanded) return;
			const y = event.y;
			const top = listHit.top + (componentFramed ? 1 : 0);
			const offset = y - top;
			if (offset < 0 || offset >= listHit.count) return;
			selected = listHit.start + offset;
			previewOffset = undefined;
			previewCache = undefined;
			notice = "";
			refresh();
			return { handled: true };
		},
		render(width: number) {
			if (closed || width < 1) return [];
			input.focused = focused;
			const height = Math.max(1, Math.min(26, controls.height()));
			const framed = width >= 24 && height >= 6;
			componentFramed = framed;
			const inner = framed ? width - 4 : width;
			const capacity = framed ? height - 3 : height;
			if (inner < 1 || capacity < 1) return [];
			const layout = bodyLayout(inner, capacity);
			const rows = layout.body.slice(0, capacity);
			const title = titleText(inner, layout.listRows);
			const hint = hintText(inner);
			if (!framed) return rows.map(line => truncateToWidth(line, width, "…"));
			return panel({ theme, width, title, body: rows, hint });
		},
	};

	return component;
}
