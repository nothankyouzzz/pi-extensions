import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, relativeBar, tabs, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { overviewLines } from "./overview.ts";
import type { Snapshot } from "./inspect.ts";
import { pages, report, share, summary, type Page, type Row } from "./report.ts";

interface Controls {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(): void;
	copy(text: string): Promise<void>;
	/** Open the History browser at one exact active-branch entry id. */
	openSource?(entryId: string): Promise<boolean>;
	notify?(message: string, level?: "info" | "warning" | "error"): void;
}

export const panelHeight = 21;

type Detail = Row & { peak: number };

// Use the largest item in each group as a visual reference. The numeric
// share still uses the group's total, not the length of the longest line.
function detailRows(snapshot: Snapshot, page: Page, width: number, height: number) {
	const rows: (Detail | string)[] = [];
	const data = report(snapshot, page);
	for (let i = 0; i < data.length;) {
		const start = i;
		let peak = 0;
		do {
			peak = Math.max(peak, data[i++].fraction ?? 0);
		} while (i < data.length && data[i].style !== "heading");
		if (start && height >= 10) rows.push("");
		for (const row of data.slice(start, i)) {
			if (row.style === "note" && width >= 8) {
				for (const label of wrapTextWithAnsi(row.label, width)) rows.push({ ...row, label, peak });
			} else rows.push({ ...row, peak });
		}
	}
	return rows;
}

function renderRow(row: Detail, width: number, theme: Theme, active = false) {
	if (row.style === "note") return theme.fg("muted", row.label);
	const heading = row.style === "heading";
	const value = heading ? "Tokens" : row.value ?? "";
	const amountWidth = Math.min(width, Math.max(width >= 45 ? 10 : 0, visibleWidth(value)));
	const showShare = width >= 40;
	const barWidth = width >= 56 ? Math.min(22, Math.floor(width / 4)) : 0;
	const reserved = amountWidth + (showShare ? 8 : 0) + (barWidth ? barWidth + 2 : 1);
	const markerWidth = row.source && width - reserved > 2 ? 2 : 0;
	const labelWidth = width - reserved - markerWidth;
	if (heading) {
		const name = theme.bold(theme.fg("accent", row.label));
		if (width < 56) return name;
		const bar = row.peak ? "Relative size" : "";
		const share = row.peak ? "Share" : "";
		return cell(name, labelWidth) + theme.fg("muted",
			" " + cell(bar, barWidth) + " " + cell(value, amountWidth, "right") + cell(share, 8, "right"));
	}
	let line = markerWidth ? theme.fg(active ? "accent" : "dim", active ? "› " : "  ") : "";
	if (labelWidth > 0) {
		const label = active ? theme.bold(theme.fg("accent", row.label)) : row.label;
		line += cell(label, labelWidth) + " ";
	}
	const ratio = row.fraction;
	if (barWidth) line += relativeBar(theme, "mdLink", ratio, row.peak, barWidth) + " ";
	line += theme.fg("text", cell(value, amountWidth, "right"));
	if (showShare && ratio !== undefined) {
		line += theme.fg("muted", cell(share(ratio), 8, "right"));
	}
	return line;
}

function labels(width: number, index: number) {
	const names = width >= 40 ? pages : width >= 24 ? ["Main", "Msgs", "Tools", "Top"] : ["1", "2", "3", "4"];
	return names.map((name, i) => i === index ? `[${name}]` : name);
}

export function createPanel(snapshot: Snapshot, initial: Page, controls: Controls): Component & { dispose(): void } {
	const { theme, keys } = controls;
	let index = pages.indexOf(initial);
	let offset = 0;
	let pageHeight = 1;
	let tabRow = -1;
	let tabStart = 0;
	let tabLabels: string[] = [];
	let notice = "";
	let copying = false;
	let closed = false;
	let opening = false;
	let selected = 0;
	let layout: { width: number; height: number; page: Page; rows: (Detail | string)[]; selectable: { rowIndex: number; row: Detail }[] } | undefined;

	function select(next: number) {
		index = (next + pages.length) % pages.length;
		offset = 0;
		selected = 0;
		layout = undefined;
		notice = "";
		controls.redraw();
	}

	function scroll(next: number) {
		offset = viewport(layout?.rows.length ?? 0, next, pageHeight).start;
		notice = "";
		controls.redraw();
	}

	function moveSelected(next: number) {
		const count = snapshot.heaviest.length;
		selected = count ? Math.max(0, Math.min(count - 1, next)) : 0;
		notice = "";
		const entry = layout?.selectable[selected];
		if (entry && layout) {
			if (entry.rowIndex < offset) offset = entry.rowIndex;
			else if (entry.rowIndex >= offset + pageHeight) offset = entry.rowIndex - pageHeight + 1;
			offset = viewport(layout.rows.length, offset, pageHeight).start;
		}
		controls.redraw();
	}

	async function openSelected() {
		if (opening) return;
		const item = snapshot.heaviest[selected];
		if (!item) return;
		const entryId = item.source.entryId;
		if (!entryId) {
			notice = "Unavailable · " + (item.source.unavailable ?? "no visible History source");
			controls.redraw();
			return;
		}
		if (!controls.openSource) {
			notice = "Unavailable · History bridge is not available";
			controls.redraw();
			return;
		}
		opening = true;
		closed = true;
		controls.close();
		try {
			const opened = await controls.openSource(entryId);
			if (!opened) controls.notify?.("History extension is not available.", "warning");
		} catch {
			controls.notify?.("Could not open History.", "error");
		} finally {
			opening = false;
		}
	}

	async function copy() {
		if (copying) return;
		copying = true;
		try {
			await controls.copy(summary(snapshot));
			notice = "Summary copied";
		} catch {
			notice = "Copy failed · try /context text";
		} finally {
			copying = false;
			if (!closed) controls.redraw();
		}
	}

	return {
		invalidate() { layout = undefined; },
		dispose() { closed = true; },
		handleInput(data) {
			if (closed) return;
			const activePage = pages[index];
			const nav = navigation(data, keys);
			if (nav === "cancel" || quitPanel(data)) {
				closed = true;
				controls.close();
			} else if (nav === "confirm") {
				if (activePage === "Heaviest") void openSelected();
				else {
					closed = true;
					controls.close();
				}
			} else if (nav) {
				if (activePage === "Heaviest") {
					const step = nav === "up" ? -1 : nav === "down" ? 1 : nav === "pageUp" ? -pageHeight : pageHeight;
					moveSelected(selected + step);
				} else scroll(offset + navStep(nav, pageHeight));
			} else if (matchesKey(data, "home")) {
				if (activePage === "Heaviest") moveSelected(0);
				else scroll(0);
			} else if (matchesKey(data, "end")) {
				if (activePage === "Heaviest") moveSelected(snapshot.heaviest.length - 1);
				else scroll(Infinity);
			} else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) select(index - 1);
			else if (matchesKey(data, "right") || matchesKey(data, "tab")) select(index + 1);
			else if (/^[1-4]$/.test(data)) select(Number(data) - 1);
			else if (matchesKey(data, "c")) void copy();
		},
		handleMouse(event) {
			if (closed) return;
			if (event.type === "wheel" && event.wheelDelta) {
				if (pages[index] === "Heaviest") moveSelected(selected + Math.trunc(event.wheelDelta));
				else scroll(offset + event.wheelDelta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left" || event.y !== tabRow) return;
			let x = tabStart;
			for (const [i, label] of tabLabels.entries()) {
				const end = x + visibleWidth(label);
				if (event.x >= x && event.x < end) {
					select(i);
					return { handled: true };
				}
				x = end + 2;
			}
		},
		render(width) {
			const height = Math.min(panelHeight, controls.height());
			if (width < 1 || height < 1) return [];
			const framed = height >= 6 && width >= 24;
			const padding = framed && width >= 56 ? " " : "";
			const inner = width - (framed ? 4 : 0) - 2 * padding.length;
			const showTabs = height >= 2 && inner >= 12;
			const dividers = framed && height >= 18;
			tabStart = framed ? 2 + padding.length : 0;
			tabRow = !showTabs ? -1 : framed ? 1 : 0;
			tabLabels = showTabs ? labels(inner, index) : [];
			pageHeight = height - (framed ? 3 : 0) - (showTabs ? 1 : 0) - (dividers ? 2 : 0);
			const activePage = pages[index];
			if (layout?.width !== inner || layout.height !== pageHeight || layout.page !== activePage) {
				const rows = activePage === "Overview" ? overviewLines(snapshot, theme, inner, pageHeight)
					: detailRows(snapshot, activePage, inner, pageHeight);
				const selectable: { rowIndex: number; row: Detail }[] = [];
				rows.forEach((row, rowIndex) => {
					if (typeof row !== "string" && row.source) selectable.push({ rowIndex, row });
				});
				layout = { width: inner, height: pageHeight, page: activePage, rows, selectable };
			}
			const { rows } = layout;
			const { start, end } = viewport(rows.length, offset, pageHeight);
			offset = start;
			const selectedRow = activePage === "Heaviest" ? layout.selectable[selected]?.rowIndex : undefined;
			const body = rows.slice(start, end).map((row, i) =>
				typeof row === "string" ? row : renderRow(row, inner, theme, start + i === selectedRow));
			if (dividers) {
				const rule = theme.fg("borderMuted", "─".repeat(inner));
				body.unshift(rule);
				body.push(rule);
			}
			if (showTabs) {
				let bar = tabs(theme, tabLabels, index);
				const room = inner - visibleWidth(bar) - 2;
				if (snapshot.modelLabel && room >= 12) {
					const label = visibleWidth(snapshot.modelLabel) <= room ? snapshot.modelLabel
						: snapshot.modelLabel.slice(snapshot.modelLabel.indexOf("/") + 1);
					const size = Math.min(visibleWidth(label), room);
					bar = cell(bar, inner - size) + theme.fg("muted", cell(label, size));
				}
				body.unshift(bar);
			}
			if (!framed) {
				if (notice) {
					body[0] = notice;
					tabRow = -1;
				}
				return body.map(line => cell(line, inner));
			}
			const more = rows.length > pageHeight;
			const range = more ? ` · ${start + 1}–${end}/${rows.length}` : "";
			const hint = (key: string, text: string) => theme.fg("text", key) + theme.fg("dim", " " + text);
			const selectedSource = activePage === "Heaviest" ? snapshot.heaviest[selected]?.source : undefined;
			const status = selectedSource
				? selectedSource.entryId ? "Enter opens History" : "Unavailable · " + (selectedSource.unavailable ?? "no visible History source")
				: "";
			const help = activePage === "Heaviest"
				? inner >= 64
					? theme.fg(selectedSource?.entryId ? "muted" : "warning", status) + "   " + hint("↑↓", "select") +
						"   " + hint("c", "copy summary") + "   " + hint("Esc", "close")
					: inner >= 34 ? status + " · ↑↓ · Esc" : selectedSource?.entryId ? "Enter History · Esc" : "Unavailable · Esc"
				: inner >= 64
					? hint(padding + "←→ Tab", "switch") + (more ? "   " + hint("↑↓ PgUp/PgDn", "scroll") : "") +
						"   " + hint("c", "copy summary") + "   " + hint("Esc", "close")
					: inner >= 34 ? "Tab switch · " + (more ? "↑↓ · " : "") + "c copy · q close" : "Tab ↑↓ c copy q quit";
			return panel({ theme, width, body: body.map(line => padding + cell(line, inner)), title: "Context" + range, hint: notice || help });
		},
	};
}
