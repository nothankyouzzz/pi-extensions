import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type KeybindingsManager, type KeyId } from "@earendil-works/pi-tui";

// Preserve SGR colors, but not embedded newlines or cursor controls.
export function singleLine(text: string): string {
	return text.replace(/\x1b(?!\[[0-9;:]*m)|[\x00-\x1a\x1c-\x1f\x7f-\x9f]/g, " ").trim();
}

/** Fixed terminal columns, not JS string length. Input may contain SGR colors. */
export function cell(text: string, width: number, align: "left" | "right" = "left"): string {
	if (width <= 0) return "";
	if (align === "left") return truncateToWidth(text, width, "…", true);
	const value = truncateToWidth(text, width, "…");
	return " ".repeat(Math.max(0, width - visibleWidth(value))) + value;
}

/** A single flexible column consumes the space left by the fixed columns.
 * Callers decide when a narrow layout should replace the table. */
export function table(width: number, columns: readonly ("fill" | number)[], gap = " ") {
	const fixed = columns.reduce<number>((sum, col) => col === "fill" ? sum : sum + col, 0);
	const remaining = width - fixed - (columns.length - 1) * visibleWidth(gap);
	if (columns.filter(c => c === "fill").length !== 1) throw new Error("Expected one flexible column.");
	return {
		available: remaining,
		row(...values: string[]) {
			const cells = columns.map((col, i) => cell(values[i] ?? "", col === "fill" ? remaining : col, col === "fill" ? "left" : "right"));
			return truncateToWidth(cells.join(gap), width, "…");
		},
	};
}

export function tabs(theme: Theme, labels: readonly string[], selected: number): string {
	return labels.map((label, index) => theme.fg(index === selected ? "accent" : "dim", singleLine(label))).join("  ");
}

export function meter(fraction: number, width: number): string {
	const size = Math.max(0, Math.floor(width));
	const full = Math.round(Math.max(0, Math.min(1, fraction || 0)) * size);
	return "█".repeat(full) + "░".repeat(size - full);
}

export function viewport(length: number, offset: number, height: number) {
	const size = Math.max(0, height);
	const start = Math.max(0, Math.min(offset, length - size));
	return { start, end: Math.min(length, start + size) };
}

/** For lists, not text fields. Let the host's configured bindings win over aliases. */
export function navigation(data: string, keys: Pick<KeybindingsManager, "matches">) {
	for (const key of ["cancel", "confirm", "up", "down", "pageUp", "pageDown"] as const) {
		if (keys.matches(data, `tui.select.${key}`)) return key;
	}
	if (matchesKey(data, "j")) return "down";
	if (matchesKey(data, "k")) return "up";
	if (matchesKey(data, "pageDown")) return "pageDown";
	if (matchesKey(data, "pageUp")) return "pageUp";
	return undefined;
}

interface Panel {
	theme: Theme;
	width: number;
	title: string;
	body: readonly string[];
	hint: string;
}

/** The caller chooses the visible body. A frame adds four columns and three rows.
 * Render with the current theme: no stored ANSI strings or host references. */
export function panel({ theme, width, title, body, hint }: Panel): string[] {
	if (width <= 0) return [];
	if (width < 8) return body.map(text => truncateToWidth(text, width, "…"));
	const border = (text: string) => theme.fg("border", text);
	const heading = truncateToWidth(" " + singleLine(title) + " ", width - 2, "…");
	const row = (text: string) => border("│ ") + cell(text, width - 4) + border(" │");
	return [
		border("╭") + theme.bold(theme.fg("accent", heading)) + border("─".repeat(width - 2 - visibleWidth(heading)) + "╮"),
		...body.map(row),
		row(theme.fg("dim", singleLine(hint))),
		border("╰" + "─".repeat(width - 2) + "╯"),
	];
}

interface Report {
	width: number;
	maxRows?: number;
	title(): string;
	rows(theme: Theme, width: number): string[];
	/** Immutable identity changing when report data changes (not on scroll). */
	revision?(): unknown;
	actions?: readonly { key: KeyId; label: string; run(): void }[];
}

/** Read-only reports share scrolling, key handling, framing and invalidation.
 * No global listeners. Editors keep their own focus and submission semantics. */
export async function showReport(ctx: ExtensionCommandContext, report: Report) {
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let offset = 0, page = 1;
		let cached: { width: number; revision: unknown; rows: string[] } | undefined;
		return {
			invalidate() { cached = undefined; },
			handleInput(data) {
				const command = navigation(data, keys);
				if (command === "cancel" || command === "confirm" || matchesKey(data, "q")) return done();
				if (command === "up") offset--;
				else if (command === "down") offset++;
				else if (command === "pageUp") offset -= page;
				else if (command === "pageDown") offset += page;
				else {
					const action = report.actions?.find(item => matchesKey(data, item.key));
					if (!action) return;
					action.run();
					cached = undefined;
				}
				tui.requestRender();
			},
			render(width) {
				if (width <= 0) return [];
				const height = Math.max(1, tui.terminal.rows - 2);
				const framed = width >= 8 && height >= 4;
				const inner = framed ? width - 4 : width;
				const revision = report.revision?.();
				if (!cached || cached.width !== inner || cached.revision !== revision) {
					cached = { width: inner, revision, rows: report.rows(theme, inner) };
				}
				const { rows } = cached;
				page = Math.min(report.maxRows ?? Infinity, framed ? height - 3 : height);
				const { start, end } = viewport(rows.length, offset, page);
				offset = start;
				const body = rows.slice(start, end);
				if (!framed) return body.map(line => truncateToWidth(line, width, "…"));
				const more = rows.length > page;
				const hint = [
					...(more ? [`${start + 1}-${end}/${rows.length}`, "↑↓ scroll", "PgUp/PgDn"] : []),
					"Esc close", ...(report.actions ?? []).map(action => action.key + " " + action.label),
				].join(" · ");
				return panel({ theme, width, title: report.title(), body, hint });
			},
		};
	}, { overlay: true, overlayOptions: { anchor: "center", width: report.width, margin: 1 } });
}
