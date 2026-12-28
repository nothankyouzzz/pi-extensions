import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, meter, navigation, panel, tabs, viewport } from "@nothankyouzzz/pi-kit/ui";
import type { Snapshot } from "./inspect.ts";
import { pages, report, summary, type Page, type Row } from "./report.ts";

interface Controls {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(): void;
	copy(text: string): Promise<void>;
}

function renderRow(row: Row, width: number, theme: Theme) {
	if (row.style === "heading") return theme.bold(theme.fg("accent", row.label));
	if (row.style === "note") return theme.fg("muted", row.label);
	const value = row.value ?? "";
	const valueWidth = Math.min(width, Math.max(width >= 45 ? 12 : 0, visibleWidth(value)));
	const bar = width >= 45 && row.fraction !== undefined
		? theme.fg("accent", meter(row.fraction, Math.min(24, Math.floor(width / 4)))) : "";
	const gap = bar ? 2 : 1;
	const labelWidth = width - valueWidth - visibleWidth(bar) - gap;
	const prefix = labelWidth > 0 ? cell(row.label, labelWidth) + " " + (bar ? `${bar} ` : "") : "";
	return prefix + theme.fg(row.style === "warning" ? "warning" : "text", cell(value, valueWidth, "right"));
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
	let layout: { width: number; rows: Row[] } | undefined;

	function select(next: number) {
		index = (next + pages.length) % pages.length;
		offset = 0;
		layout = undefined;
		notice = "";
		controls.redraw();
	}

	function scroll(next: number) {
		offset = viewport(layout?.rows.length ?? 0, next, pageHeight).start;
		notice = "";
		controls.redraw();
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
			const nav = navigation(data, keys);
			if (nav === "cancel" || nav === "confirm" || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
				closed = true;
				controls.close();
			} else if (nav === "up") scroll(offset - 1);
			else if (nav === "down") scroll(offset + 1);
			else if (nav === "pageUp") scroll(offset - pageHeight);
			else if (nav === "pageDown") scroll(offset + pageHeight);
			else if (matchesKey(data, "home")) scroll(0);
			else if (matchesKey(data, "end")) scroll(Infinity);
			else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) select(index - 1);
			else if (matchesKey(data, "right") || matchesKey(data, "tab")) select(index + 1);
			else if (/^[1-4]$/.test(data)) select(Number(data) - 1);
			else if (matchesKey(data, "c")) void copy();
		},
		handleMouse(event) {
			if (closed) return;
			if (event.type === "wheel" && event.wheelDelta) {
				scroll(offset + event.wheelDelta);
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
			const height = Math.min(24, controls.height());
			if (width < 1 || height < 1) return [];
			const framed = height >= 6 && width >= 24;
			const inner = framed ? width - 4 : width;
			const showTabs = height >= 2 && inner >= 12;
			tabStart = framed ? 2 : 0;
			tabRow = !showTabs ? -1 : framed ? 1 : 0;
			tabLabels = showTabs ? labels(inner, index) : [];
			pageHeight = height - (framed ? 3 : 0) - (showTabs ? 1 : 0);
			if (layout?.width !== inner) {
				const rows = report(snapshot, pages[index]).flatMap(row => row.style === "note" && inner >= 8
					? wrapTextWithAnsi(row.label, inner).map(label => ({ ...row, label })) : [row]);
				layout = { width: inner, rows };
			}
			const { rows } = layout;
			const { start, end } = viewport(rows.length, offset, pageHeight);
			offset = start;
			const body = rows.slice(start, end).map(row => renderRow(row, inner, theme));
			if (showTabs) body.unshift(tabs(theme, tabLabels, index));
			if (!framed) {
				if (notice) {
					body[0] = notice;
					tabRow = -1;
				}
				return body.map(line => cell(line, inner));
			}
			// Keep the tab bar in the same place when switching to a shorter list.
			while (body.length < height - 3) body.push("");
			const range = rows.length > pageHeight ? ` · ${start + 1}–${end}/${rows.length}` : "";
			const model = snapshot.modelLabel && inner >= 40 ? ` · ${snapshot.modelLabel}` : "";
			const help = inner >= 64 ? "←→ Tab switch   ↑↓ PgUp/PgDn scroll   c copy summary   Esc close"
				: inner >= 34 ? "Tab switch · ↑↓ · c copy · q close" : "Tab ↑↓ c copy q quit";
			return panel({ theme, width, body, title: `Context${range}${model}`, hint: notice || help });
		},
	};
}
