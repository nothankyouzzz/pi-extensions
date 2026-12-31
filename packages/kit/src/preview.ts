import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { displayText } from "./message.ts";
import { cell, viewport } from "./ui.ts";

export function previewSnippet(text: string) {
	return displayText(text).replace(/\s+/g, " ").trim() || "(blank)";
}

/** One selected item's unstyled preview. The browser owns selection,
 * keyboard bindings, actions and how much room to give the preview. */
export function textPreview<T extends { id: string; text: string }>(theme: Theme, heading?: (item: T) => string) {
	let width = 80, page = 1, offset = 0;
	let cache: { id: string; width: number; lines: string[] } | undefined;

	function layout(item: T) {
		if (cache?.id === item.id && cache.width === width) return cache.lines;
		const text = heading ? heading(item) + "\n\n" + item.text : item.text;
		const lines = displayText(text).split("\n").flatMap(line => line ? wrapTextWithAnsi(line, width) : [""]);
		cache = { id: item.id, width, lines };
		return lines;
	}

	return {
		get page() { return page; },
		reset() { offset = 0; cache = undefined; },
		scroll(item: T, delta: number) {
			const next = viewport(layout(item).length, offset + delta, page).start;
			if (next === offset) return false;
			offset = next;
			return true;
		},
		rows(item: T, columns: number, height: number) {
			width = Math.max(1, columns);
			page = Math.max(1, height);
			const lines = layout(item);
			const { start, end } = viewport(lines.length, offset, height);
			offset = start;
			return lines.slice(start, end).map(line => line ? theme.fg("text", cell(line, width)) : "");
		},
	};
}
