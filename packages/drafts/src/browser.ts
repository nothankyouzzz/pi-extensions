import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type KeybindingsManager, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cell, defineShortcuts, navStep, navigation, panel, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import type { Draft, DraftStash } from "./stash.ts";

export interface DraftAction { action: "switch" | "insert"; id: string; }
export const editorKeys = defineShortcuts("stash", "Editor", {
	stash: ["Alt+S", "Stash or restore", "Stash the editor draft. In an empty editor restore the latest draft. /drafts lists them."],
});
export const draftKeys = defineShortcuts("drafts", "Drafts", {
	insert: ["Alt+I", "Insert draft", "Append to the editor without consuming the draft. Ctrl+Enter also works."],
	remove: ["Alt+D", "Remove draft", "Remove the selected draft from the stash. Delete also works."],
});

export interface DraftBrowserControls {
	editor?: typeof editorKeys.defaults;
	bindings?: typeof draftKeys.defaults;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(result?: DraftAction): void;
}
export type DraftBrowserComponent = Component & { close(): void; dispose(): void; };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

// Display-only copy: no terminal controls, bidi overrides or tabs.
const safe = (text: string) => stripTerminalSequences(text)
	.replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
	.replace(/[\p{Bidi_Control}\u2028\u2029]/gu, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const snippet = (text: string) => safe(text).replace(/\s+/g, " ").trim();

export function createBrowser(stash: DraftStash, controls: DraftBrowserControls): DraftBrowserComponent {
	const { theme, keys, bindings = draftKeys.defaults, editor = editorKeys.defaults } = controls;
	let selected = 0, expanded = false, previewOffset = 0, previewPage = 1, listPage = 1, innerWidth = 80;
	let notice = "", closed = false, framed = false;
	let cache: { id: string; width: number; lines: string[] } | undefined;
	let hit: { top: number; count: number; start: number } | undefined;

	const count = () => stash.list().length;
	const clampSelection = () => { selected = count() ? clamp(selected, 0, count() - 1) : 0; };
	const refresh = () => { if (!closed) controls.redraw(); };
	const finish = (result?: DraftAction) => {
		if (!closed) { closed = true; controls.close(result); }
	};
	const resetPreview = () => { previewOffset = 0; cache = undefined; };

	function linesFor(draft: Draft, width: number) {
		if (cache?.id === draft.id && cache.width === width) return cache.lines;
		const lines: string[] = [];
		for (const line of safe(draft.text).split("\n")) {
			if (!line) lines.push("");
			else lines.push(...wrapTextWithAnsi(line, Math.max(1, width)));
		}
		cache = { id: draft.id, width, lines };
		return lines;
	}

	function move(delta: number) {
		if (!count() || !delta) return;
		const next = clamp(selected + delta, 0, count() - 1);
		if (next === selected) return;
		selected = next;
		resetPreview();
		notice = "";
		refresh();
	}

	function scroll(delta: number) {
		const draft = stash.list()[selected];
		if (!draft || !delta) return;
		const max = Math.max(0, linesFor(draft, innerWidth).length - Math.max(1, previewPage));
		const next = clamp(previewOffset + delta, 0, max);
		if (next === previewOffset) return;
		previewOffset = next;
		notice = "";
		refresh();
	}

	function remove() {
		const draft = stash.list()[selected];
		if (!draft || !stash.remove(draft.id)) return;
		clampSelection();
		if (!count()) expanded = false;
		resetPreview();
		notice = count() ? "Draft removed" : "Last draft removed";
		refresh();
	}

	function header(draft: Draft, width: number) {
		const n = draft.text.split("\n").length;
		const meta = ` · ${selected + 1}/${count()} · ${draft.text.length} chars · ${n} ${n === 1 ? "line" : "lines"}`;
		return truncateToWidth(theme.fg("accent", "Preview") + theme.fg("muted", meta), width, "…");
	}

	function row(draft: Draft, active: boolean, width: number) {
		const text = snippet(draft.text) || "(blank)";
		if (width <= 2) return theme.fg(active ? "accent" : "dim", truncateToWidth(text, Math.max(1, width), "…"));
		const prefix = theme.fg(active ? "accent" : "dim", active ? "› " : "  ");
		let content = width - 2, meta = "";
		if (width >= 36) {
			const label = ` ${draft.text.length}c`;
			if (content > visibleWidth(label) + 6) {
				meta = theme.fg("dim", label);
				content -= visibleWidth(label);
			}
		}
		return truncateToWidth(prefix + theme.fg(active ? "text" : "muted", cell(text, Math.max(1, content))) + meta, width, "…");
	}

	const HINTS = {
		preview: [[76, `↑↓ PgUp/PgDn scroll · Space list · Enter switch · ${bindings.insert.label} insert · Del remove · Esc back`],
			[42, `↑↓ scroll · Space list · Enter switch · ${bindings.insert.label} insert · Del · Esc`],
			[22, `↑↓ Space Enter ${bindings.insert.label} Del Esc`], [0, "Space Enter Esc"]],
		list: [[72, `↑↓ select · Space preview · Enter switch · ${bindings.insert.label} insert · Del remove · Esc close`],
			[44, `↑↓ select · Space preview · Enter switch · ${bindings.insert.label} insert · Del · Esc`],
			[24, `↑↓ Space Enter ${bindings.insert.label} Del Esc`], [0, "↑↓ Enter Esc"]],
	} as const;

	function hint(width: number) {
		if (notice) return notice;
		if (!count()) return width >= 34 ? `${editor.stash.label} stashes editor draft · Esc close` : "Esc close";
		return (expanded ? HINTS.preview : HINTS.list).find(([min]) => width >= min)![1];
	}

	function body(width: number, capacity: number): string[] {
		const drafts = stash.list();
		clampSelection();
		const rows: string[] = [];
		hit = undefined;
		if (capacity < 1) return rows;
		if (!drafts.length) {
			rows.push(theme.fg("muted", cell(`No drafts on this branch. Press ${editor.stash.label} in the editor to stash one.`, width)));
			if (capacity >= 2) rows.push(theme.fg("dim", cell("Esc closes.", width)));
			return rows;
		}
		const draft = drafts[selected];
		const pushPreview = (textRows: number) => {
			const lines = linesFor(draft, width);
			previewPage = Math.max(1, textRows);
			previewOffset = clamp(previewOffset, 0, Math.max(0, lines.length - textRows));
			for (const line of lines.slice(previewOffset, previewOffset + textRows)) {
				rows.push(line ? theme.fg("text", cell(line, width)) : "");
			}
		};
		if (expanded) {
			rows.push(header(draft, width));
			pushPreview(Math.max(0, capacity - 1));
			return rows;
		}
		const planned = capacity >= 6 ? Math.min(8, Math.max(4, Math.floor(capacity / 2))) : capacity >= 4 ? 3 : 0;
		const listRows = Math.min(capacity - planned, drafts.length);
		const view = viewport(drafts.length, selected - Math.floor(listRows / 2), listRows);
		listPage = Math.max(1, listRows);
		hit = { top: 0, count: view.end - view.start, start: view.start };
		for (let i = view.start; i < view.end; i++) rows.push(row(drafts[i], i === selected, width));
		const remaining = capacity - rows.length;
		if (remaining >= 3) {
			rows.push(theme.fg("borderMuted", "─".repeat(Math.max(0, width))));
			rows.push(header(draft, width));
			pushPreview(remaining - 2);
		}
		return rows;
	}

	const component: DraftBrowserComponent = {
		invalidate() { resetPreview(); },
		dispose() { closed = true; resetPreview(); },
		close() { finish(); },
		handleInput(data: string) {
			if (closed) return;
			const drafts = stash.list();
			if (quitPanel(data)) return finish();
			if (matchesKey(data, "escape")) {
				if (!expanded) return finish();
				expanded = false;
				resetPreview();
				notice = "";
				return refresh();
			}
			if (matchesKey(data, "space")) {
				if (!drafts.length) return;
				expanded = !expanded;
				resetPreview();
				notice = "";
				return refresh();
			}
			const draft = drafts[selected];
			if (!draft) return;
			if (keys.matches(data, "tui.select.confirm")) return finish({ action: "switch", id: draft.id });
			if (matchesKey(data, bindings.insert.key) || matchesKey(data, "ctrl+enter")) return finish({ action: "insert", id: draft.id });
			if (matchesKey(data, "delete") || matchesKey(data, bindings.remove.key)) return remove();
			if (matchesKey(data, "home")) return expanded ? scroll(-Infinity) : move(-drafts.length);
			if (matchesKey(data, "end")) return expanded ? scroll(Infinity) : move(drafts.length);
			const nav = navigation(data, keys);
			if (!nav || nav === "cancel" || nav === "confirm") return;
			const step = navStep(nav, expanded ? previewPage : listPage);
			if (expanded) scroll(step);
			else move(step);
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed || !count()) return;
			if (event.type === "wheel" && event.wheelDelta) {
				const delta = Math.trunc(event.wheelDelta);
				if (expanded) scroll(delta);
				else move(delta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left" || !hit || expanded) return;
			const offset = event.y - (hit.top + (framed ? 1 : 0));
			if (offset < 0 || offset >= hit.count) return;
			selected = hit.start + offset;
			resetPreview();
			notice = "";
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
			innerWidth = inner;
			const rows = body(inner, capacity).slice(0, capacity);
			if (!framed) return rows.map(line => truncateToWidth(line, width, "…"));
			const title = expanded ? `Drafts · Preview · ${selected + 1}/${count()}`
				: count() ? `Drafts · ${count()} ${count() === 1 ? "draft" : "drafts"}` : "Drafts";
			return panel({ theme, width, title, body: rows, hint: hint(inner) });
		},
	};

	return component;
}
