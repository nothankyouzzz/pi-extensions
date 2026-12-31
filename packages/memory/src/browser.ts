import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, truncateToWidth, wrapTextWithAnsi,
	type Component, type KeybindingsManager, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cell, navStep, navigation, panel, previewSnippet, quitPanel, textPreview, viewport } from "@nothankyouzzz/pi-kit/extension";
import type { MemoryItem, MemoryKind, MemoryScope } from "./store.ts";

export interface MemoryBrowserAction {
	action: "use" | "approve" | "edit" | "scope" | "delete";
	id: string;
	kind: MemoryKind;
	scope: MemoryScope;
}

export interface MemoryBrowserGroups {
	project: MemoryItem[];
	global: MemoryItem[];
}

export interface MemoryBrowserControls {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(result?: MemoryBrowserAction): void;
}

export type MemoryBrowserComponent = Component & { close(): void; dispose(): void; };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function createMemoryBrowser(groups: MemoryBrowserGroups, initialScope: MemoryScope, controls: MemoryBrowserControls): MemoryBrowserComponent {
	const { theme, keys } = controls;
	let scope: MemoryScope = initialScope;
	let selected = 0, expanded = false, listPage = 1;
	let closed = false, framed = false;
	const preview = textPreview<MemoryItem>(theme, item => `Source · session ${item.source.sessionId} · entry ${item.source.entryId ?? "none"}`);
	let hit: { count: number; start: number } | undefined;

	const items = () => groups[scope];
	const clampSelection = () => { const list = items(); selected = list.length ? clamp(selected, 0, list.length - 1) : 0; };
	const refresh = () => { if (!closed) controls.redraw(); };
	const finish = (result?: MemoryBrowserAction) => { if (!closed) { closed = true; controls.close(result); } };
	const reset = () => { selected = 0; expanded = false; preview.reset(); };

	function move(delta: number) {
		const list = items();
		if (!list.length || !delta) return;
		const next = clamp(selected + delta, 0, list.length - 1);
		if (next === selected) return;
		selected = next;
		preview.reset();
		refresh();
	}

	function scroll(delta: number) {
		const item = items()[selected];
		if (!item || !delta || !preview.scroll(item, delta)) return;
		refresh();
	}

	function header(item: MemoryItem, width: number) {
		const kind = item.kind === "proposal" ? "Pending proposal" : "Note";
		const meta = ` · ${selected + 1}/${items().length} · ${item.text.length} chars`;
		return truncateToWidth(theme.fg("accent", `${kind} · ${item.id}`) + theme.fg("muted", meta), width, "…");
	}

	function row(item: MemoryItem, active: boolean, width: number) {
		const text = previewSnippet(item.text);
		const prefix = theme.fg(active ? "accent" : "dim", active ? "› " : "  ");
		if (width <= 2) return theme.fg(active ? "accent" : "dim", truncateToWidth(text, Math.max(1, width), "…"));
		const tag = item.kind === "proposal" ? "pending" : "note";
		const tagWidth = tag.length + 1 + item.id.length + 1;
		if (width - 2 - tagWidth < 4) {
			return truncateToWidth(prefix + theme.fg(active ? "text" : "muted", cell(text, Math.max(1, width - 2))), width, "…");
		}
		const label = theme.fg(item.kind === "proposal" ? "warning" : "muted", tag) + theme.fg("dim", ` ${item.id}`);
		return truncateToWidth(prefix + label + " " + theme.fg(active ? "text" : "muted", cell(text, width - 2 - tagWidth)), width, "…");
	}

	function hint(width: number) {
		const item = items()[selected];
		if (!item) return width >= 30 ? "Tab project/global · Esc close" : "Tab · Esc";
		if (expanded) return width >= 40 ? "↑↓ scroll · Space list · Esc back" : "Space · Esc";
		const keysHint = item.kind === "proposal" ? "Enter/a approve · s scope · e edit · d decline" : "Enter append · e correct · d delete";
		const full = `↑↓ select · ${keysHint} · Tab view · Space preview · Esc close`;
		const medium = `↑↓ · ${keysHint} · Space · Esc`;
		return width >= full.length + 4 ? full : width >= 48 ? medium : width >= 26 ? (item.kind === "proposal" ? "Enter approve · e · d · Esc" : "Enter use · e · d · Esc") : "Enter Esc";
	}

	function body(width: number, capacity: number): string[] {
		clampSelection();
		const list = items();
		const rows: string[] = [];
		hit = undefined;
		if (!list.length) {
			const message = scope === "project"
				? "No project memories. Add one with /memory add <text>; the agent can propose one for review."
				: "No global memories. Use /memory add --global <text> to save one after review.";
			for (const line of wrapTextWithAnsi(message, Math.max(1, width))) rows.push(theme.fg("muted", cell(line, width)));
			if (capacity >= 2) rows.push(theme.fg("dim", cell("Esc closes.", width)));
			return rows.slice(0, capacity);
		}
		const item = list[selected];
		const pushPreview = (lineCount: number) => rows.push(...preview.rows(item, width, lineCount));
		if (expanded) {
			rows.push(header(item, width));
			pushPreview(Math.max(0, capacity - 1));
			return rows;
		}
		const planned = capacity >= 7 ? Math.min(6, Math.max(3, Math.floor(capacity / 2))) : 0;
		const listRows = Math.max(1, Math.min(capacity - planned, list.length));
		const view = viewport(list.length, selected - Math.floor(listRows / 2), listRows);
		listPage = listRows;
		hit = { count: view.end - view.start, start: view.start };
		for (let i = view.start; i < view.end; i++) rows.push(row(list[i], i === selected, width));
		const remaining = capacity - rows.length;
		if (remaining >= 3 && planned) {
			rows.push(theme.fg("borderMuted", "─".repeat(Math.max(0, width))));
			rows.push(header(item, width));
			pushPreview(remaining - 2);
		}
		return rows.slice(0, capacity);
	}

	const component: MemoryBrowserComponent = {
		invalidate() { preview.reset(); },
		dispose() { closed = true; preview.reset(); },
		close() { finish(); },
		handleInput(data: string) {
			if (closed) return;
			if (quitPanel(data)) return finish();
			if (keys.matches(data, "tui.select.cancel")) {
				if (!expanded) return finish();
				expanded = false;
				preview.reset();
				return refresh();
			}
			if (matchesKey(data, "tab")) {
				scope = scope === "project" ? "global" : "project";
				reset();
				return refresh();
			}
			const item = items()[selected];
			if (matchesKey(data, "space")) {
				if (!item) return;
				expanded = !expanded;
				preview.reset();
				return refresh();
			}
			if (item) {
				const act = (action: MemoryBrowserAction["action"]) =>
					finish({ action, id: item.id, kind: item.kind, scope });
				if (keys.matches(data, "tui.select.confirm")) {
					return act(item.kind === "note" ? "use" : "approve");
				}
				if (matchesKey(data, "a") && item.kind === "proposal") return act("approve");
				if (matchesKey(data, "s") && item.kind === "proposal") return act("scope");
				if (matchesKey(data, "e")) return act("edit");
				if (matchesKey(data, "delete") || matchesKey(data, "d")) return act("delete");
				if (matchesKey(data, "home")) return expanded ? scroll(-Infinity) : move(-items().length);
				if (matchesKey(data, "end")) return expanded ? scroll(Infinity) : move(items().length);
				const nav = navigation(data, keys);
				if (!nav || nav === "cancel" || nav === "confirm") return;
				const step = navStep(nav, expanded ? preview.page : listPage);
				if (expanded) scroll(step);
				else move(step);
			}
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed) return;
			const list = items();
			if (!list.length) return;
			if (event.type === "wheel" && event.wheelDelta) {
				const delta = Math.trunc(event.wheelDelta);
				if (expanded) scroll(delta);
				else move(delta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left" || !hit || expanded) return;
			const offset = event.y - (framed ? 1 : 0);
			if (offset < 0 || offset >= hit.count) return;
			selected = hit.start + offset;
			preview.reset();
			refresh();
			return { handled: true };
		},
		render(width: number) {
			if (closed || width < 1) return [];
			const height = Math.max(1, Math.min(24, controls.height()));
			framed = width >= 24 && height >= 6;
			const inner = framed ? width - 4 : width;
			const capacity = framed ? height - 3 : height;
			if (inner < 1 || capacity < 1) return [];
			const rows = body(inner, capacity).slice(0, capacity);
			if (!framed) return rows.map(line => truncateToWidth(line, width, "…"));
			const list = items();
			const pending = list.filter(item => item.kind === "proposal").length;
			const notes = list.length - pending;
			const scopeLabel = scope === "project" ? "Project" : "Global";
			const stats = list.length
				? ` · ${notes} ${notes === 1 ? "note" : "notes"}${pending ? ` · ${pending} pending` : ""}`
				: " · empty";
			const title = expanded && list[selected]
				? `Memory · ${scopeLabel} · Preview · ${selected + 1}/${list.length}`
				: `Memory · ${scopeLabel}${stats}`;
			return panel({ theme, width, title, body: rows, hint: hint(inner) });
		},
	};

	return component;
}
