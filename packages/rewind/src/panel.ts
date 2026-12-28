import { generateDiffString, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi, type KeybindingsManager, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import type { TrackedChange } from "./checkpoints.ts";
import { isRestorable } from "./format.ts";

export type RewindAction = { type: "restore" | "export"; id: number };

export interface RewindView {
	changes: readonly TrackedChange[];
	review?: string;
	enabled: boolean;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	done(action?: RewindAction): void;
}

const MAX_PREVIEW_ROWS = 500;
const MAX_RAW_LINE = 400;

function wrapPlain(text: string, width: number): string[] {
	const clean = plainLine(text);
	if (!clean) return [""];
	const clipped = clean.length > MAX_RAW_LINE ? clean.slice(0, MAX_RAW_LINE - 1) + "…" : clean;
	return wrapTextWithAnsi(clipped, Math.max(1, width));
}

function diffLines(change: TrackedChange): string[] {
	const raw = generateDiffString(change.before ?? "", change.after, 3).diff.split("\n");
	if (raw.length <= MAX_PREVIEW_ROWS) return raw;
	return [...raw.slice(0, MAX_PREVIEW_ROWS), `… diff truncated after ${MAX_PREVIEW_ROWS} lines (${raw.length} total). Export the pre-edit copy to inspect all of it.`];
}

function listRow(change: TrackedChange, active: boolean, inner: number, theme: Theme): string {
	const marker = active ? theme.fg("accent", "› ") : "  ";
	const used = 2;
	const id = `#${change.id}`;
	const path = plainLine(change.path);
	const tone = isRestorable(change) ? "success" : "muted";
	if (inner - used < 30) return marker + cell(`${id} ${path}`, Math.max(1, inner - used));
	if (inner - used < 56) {
		const idWidth = 4;
		const pathWidth = Math.max(8, inner - used - idWidth - 1);
		return marker + cell(id, idWidth) + " " + cell(path, pathWidth);
	}
	const idWidth = 4;
	const turnWidth = 7;
	const toolWidth = 10;
	const statusText = isRestorable(change) ? "restorable" : "new file";
	const statusWidth = 11;
	const pathWidth = Math.max(8, inner - used - idWidth - turnWidth - toolWidth - statusWidth - 4);
	return marker + cell(id, idWidth) + " " + cell(`turn ${change.turn}`, turnWidth) + " " +
		cell(change.tool, toolWidth) + " " + cell(path, pathWidth) + " " +
		theme.fg(tone, cell(statusText, statusWidth));
}

export function createRewindPanel(view: RewindView) {
	const { changes, theme, keys, redraw, done } = view;
	let mode: "list" | "detail" = "list";
	let index = 0;
	let page = 1;
	let detailScroll = 0;
	let notice = "";
	let cacheKey = "";
	let cachedDetail: string[] = [];

	function selected(): TrackedChange | undefined {
		return changes[index];
	}

	function clearCache() {
		cacheKey = "";
		cachedDetail = [];
	}

	function detailLines(change: TrackedChange, width: number): string[] {
		const key = `${change.id}:${width}`;
		if (cacheKey === key) return cachedDetail;
		const lines: string[] = [];
		const info = [
			`Path: ${plainLine(change.path)}`,
			`Turn ${change.turn} · ${change.tool} · ${change.beforeLines === 0 ? "new file" : `${change.beforeLines} lines`} → ${change.afterLines} lines`,
			view.review ? "Read-only · tracked edit/write tools only, not the whole Git worktree." : isRestorable(change)
				? "Restore requires the current file text to equal this recorded result."
				: "Review only: this change created the file; rewind does not delete created files.",
		];
		for (const line of info) lines.push(...wrapTextWithAnsi(plainLine(line), Math.max(1, width)));
		lines.push("");
		for (const line of diffLines(change)) {
			const tone = line.startsWith("+") ? "success" : line.startsWith("-") ? "error" : "text";
			for (const wrapped of wrapPlain(line, width)) lines.push(theme.fg(tone, wrapped));
		}
		cacheKey = key;
		cachedDetail = lines;
		return lines;
	}

	function renderList(width: number, height: number, inner: number, maxBody: number): string[] {
		const body: string[] = [];
		if (!changes.length) {
			const message = view.enabled
				? "No tracked changes yet. Edit or write a workspace text file with Pi; each turn is captured here."
				: "Capture is off. Run /rewind on before making edits. History is memory only.";
			body.push(...wrapTextWithAnsi(theme.fg("dim", message), Math.max(1, inner)));
		} else {
			index = Math.max(0, Math.min(changes.length - 1, index));
			page = Math.max(1, maxBody);
			const range = viewport(changes.length, index - Math.floor(page / 2), page);
			for (let i = range.start; i < range.end; i++) body.push(listRow(changes[i], i === index, inner, theme));
		}
		page = Math.max(1, maxBody);
		const title = `${view.review ?? ("Rewind · " + (view.enabled ? "on" : "off"))} · ${changes.length} change${changes.length === 1 ? "" : "s"}`;
		const hint = changes.length ? "↑↓ move · Enter preview · q close" : "q close";
		return panel({ theme, width, title, body, hint }).slice(0, height);
	}

	function renderDetail(width: number, height: number, inner: number, maxBody: number): string[] {
		const change = selected();
		if (!change) return renderList(width, height, inner, maxBody);
		const lines = detailLines(change, inner);
		page = Math.max(1, maxBody);
		const range = viewport(lines.length, detailScroll, page);
		detailScroll = range.start;
		const more = lines.length > page;
		const short = inner < 56;
		const controls = [
			...(more ? [short ? "↑↓" : "↑↓ scroll"] : []),
			...(view.review ? [] : ["r restore", "e export"]),
			"Esc back",
			"q close",
		].join(" · ");
		const hint = notice || (short && !view.review ? "r restore · e export · Esc" : controls);
		const title = `${view.review ?? "Rewind"} · #${change.id} · ${plainLine(change.path)}`;
		return panel({ theme, width, title, body: lines.slice(range.start, range.end), hint }).slice(0, height);
	}

	function render(width: number) {
		if (width < 1) return [];
		const height = Math.max(1, Math.min(28, view.height()));
		const framed = width >= 8 && height >= 4;
		const inner = Math.max(1, framed ? width - 4 : width);
		const maxBody = Math.max(1, height - (framed ? 3 : 0));
		return mode === "list" ? renderList(width, height, inner, maxBody) : renderDetail(width, height, inner, maxBody);
	}

	function handleInput(data: string) {
		notice = "";
		const nav = navigation(data, keys);
		if (mode === "list") {
			if (quitPanel(data) || nav === "cancel") return done();
			if (!changes.length) return;
			if (nav === "confirm") {
				mode = "detail";
				detailScroll = 0;
				redraw();
				return;
			}
			if (matchesKey(data, "home")) index = 0;
			else if (matchesKey(data, "end")) index = changes.length - 1;
			else {
				const step = navStep(nav, page);
				if (!step) return;
				index = Math.max(0, Math.min(changes.length - 1, index + step));
			}
			detailScroll = 0;
			clearCache();
			redraw();
			return;
		}
		if (quitPanel(data)) return done();
		const change = selected();
		if (!change) {
			mode = "list";
			redraw();
			return;
		}
		if (nav === "cancel") {
			mode = "list";
			detailScroll = 0;
			clearCache();
			redraw();
			return;
		}
		if (!view.review && matchesKey(data, "r")) {
			if (!isRestorable(change)) {
				notice = "Review only: rewind never deletes created files.";
				redraw();
				return;
			}
			return done({ type: "restore", id: change.id });
		}
		if (!view.review && matchesKey(data, "e")) {
			if (!isRestorable(change)) {
				notice = "No pre-edit copy exists for a created file.";
				redraw();
				return;
			}
			return done({ type: "export", id: change.id });
		}
		if (matchesKey(data, "home")) detailScroll = 0;
		else if (matchesKey(data, "end")) detailScroll = Infinity;
		else {
			const step = navStep(nav, Math.max(1, page - 1));
			if (!step) return;
			detailScroll += step;
		}
		redraw();
	}

	function handleMouse(event: TuiMouseEvent) {
		if (mode !== "detail" || event.type !== "wheel" || !event.wheelDelta) return;
		detailScroll = Math.max(0, detailScroll + event.wheelDelta);
		redraw();
		return { handled: true, render: true };
	}

	return {
		render,
		handleInput,
		handleMouse,
		invalidate() { clearCache(); },
	};
}
