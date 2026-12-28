import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cell, panel, tabs, viewport } from "@nothankyouzzz/pi-kit/ui";

export interface Item {
	label: string;
	description?: string;
	input?: Input;
}

export interface Preview {
	title: string;
	label: string;
	description?: string;
}

export interface Page {
	title: string;
	tab: number;
	labels: string[];
	prompt?: string;
	items: Item[];
	hint: string;
}

// Keep the active tab in the visible range even when the titles themselves don't fit.
function tabStrip(theme: Theme, page: Page, width: number) {
	const { labels, tab } = page;
	const count = Math.min(labels.length, Math.max(1, Math.floor((width + 2) / 9)));
	const { start, end } = viewport(labels.length, tab - Math.floor(count / 2), count);
	const limit = Math.floor((width + 2) / count) - 2;
	const titles = labels.slice(start, end).map((text, i) => {
		const label = truncateToWidth(text, limit - 2, "…");
		return i + start === tab ? `[${label}]` : label;
	});
	const line = tabs(theme, titles, tab - start);
	function at(x: number) {
		for (const [i, title] of titles.entries()) {
			const size = visibleWidth(title);
			if (x >= 0 && x < size) return i + start;
			x -= size + 2;
		}
	}
	return { line, at };
}

interface Row {
	item: number;
	text: string;
	detail?: boolean;
	first?: boolean;
}

// Wrap before scrolling. A description, including all its continuations, belongs
// to the same click target as its label. -1 denotes non-interactive prompt text.
function wrap(page: Page, width: number, gutter: number) {
	const rows: Row[] = [];
	const available = Math.max(2, width - gutter);
	if (page.prompt) {
		for (const text of wrapTextWithAnsi(page.prompt, Math.max(2, width))) rows.push({ item: -1, text });
	}
	for (const [item, choice] of page.items.entries()) {
		const lines = choice.input?.render(width - gutter) ?? wrapTextWithAnsi(choice.label, available);
		for (const [i, text] of lines.entries()) rows.push({ item, text, first: i === 0 });
		if (choice.description) {
			for (const text of wrapTextWithAnsi(choice.description, available)) rows.push({ item, text, detail: true });
		}
	}
	return rows;
}

export function layout(theme: Theme, page: Page, width: number, height: number, cursor: number, scroll?: number) {
	const framed = width >= 16 && height >= 7;
	const inner = width - (framed ? 4 : 0);
	const gutter = inner >= 5 ? 2 : 0;
	const strip = page.labels.length > 1 && height >= 5 && inner >= 6 ? tabStrip(theme, page, inner) : undefined;
	const hint = !framed && height >= 4 && width >= 8;
	const size = height - (framed ? 3 : Number(hint)) - Number(!!strip);
	const rows = wrap(page, inner, gutter);
	const first = rows.findIndex(r => r.item === cursor);
	const last = rows.findLastIndex(r => r.item === cursor);
	// Keyboard focus reveals an entire short choice. A wheel or page key can
	// instead browse any line of a long description, carrying focus with it.
	const reveal = Math.min(first, Math.max(first - Math.floor(size / 3), last + 1 - size));
	const { start, end } = viewport(rows.length, scroll ?? reveal, size);
	const active = Math.max(rows[start].item, Math.min(cursor, rows[end - 1].item));
	const body = rows.slice(start, end).map((row, i) => {
		if (row.item === -1) return theme.bold(row.text);
		const focused = row.item === active;
		const arrow = focused && (row.first || i === 0) ? "› " : "  ";
		const prefix = gutter ? theme.fg("accent", arrow) : "";
		const color = row.detail ? "muted" : focused ? "accent" : "text";
		return prefix + theme.fg(color, row.text);
	});
	if (strip) body.unshift(strip.line);
	if (hint) body.push(theme.fg("dim", page.hint));
	const position = rows.length > size ? ` · ${start + 1}–${end}/${rows.length}` : "";
	const lines = framed ? panel({ theme, width, body, title: page.title + position, hint: page.hint })
		: body.map(text => cell(text, width));

	function hit(x: number, y: number) {
		const left = framed ? 2 : 0;
		if (x < left || x >= left + inner) return;
		const row = y - Number(framed);
		if (strip && row === 0) return { tab: strip.at(x - left) };
		const index = start + row - Number(!!strip);
		if (index < start || index >= end || rows[index].item < 0) return;
		return { item: rows[index].item, x: x - left - gutter, width: inner - gutter };
	}
	return { lines, start, size, active, hit, width, height };
}

// Read-only view for one option's complete label and description. It shares the
// list's framing and wrapping rules so narrow and very short terminals still fit.
export function previewLayout(theme: Theme, page: Preview, width: number, height: number, scroll?: number) {
	const framed = width >= 16 && height >= 7;
	const inner = width - (framed ? 4 : 0);
	const showHint = !framed && height >= 4 && width >= 8;
	const size = height - (framed ? 3 : Number(showHint));
	const rows = [
		...wrapTextWithAnsi(page.label, Math.max(2, inner)).map(text => theme.fg("accent", text)),
		...(page.description ? wrapTextWithAnsi(page.description, Math.max(2, inner)).map(text => theme.fg("muted", text)) : []),
	];
	const { start, end } = viewport(rows.length, scroll ?? 0, size);
	const body = rows.slice(start, end);
	const hint = "Esc back · ↑↓ PgUp/PgDn scroll";
	if (framed) {
		const position = rows.length > size ? ` · ${start + 1}–${end}/${rows.length}` : "";
		return { lines: panel({ theme, width, body, title: page.title + position, hint }), start, end, size };
	}
	const lines = body.map(text => cell(text, width));
	if (showHint) lines.push(cell(theme.fg("dim", hint), width));
	return { lines, start, end, size };
}
