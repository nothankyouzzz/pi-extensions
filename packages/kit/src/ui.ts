import type { ExtensionCommandContext, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type KeybindingsManager, type KeyId } from "@earendil-works/pi-tui";

/** RPC has UI, but getEditorText() cannot read the client's draft. */
export function canEditDraft(ctx: Pick<ExtensionContext, "mode" | "hasUI">) {
	return ctx.mode === "tui" && ctx.hasUI;
}

/** A wide grapheme cannot fit a one-column text component. */
export function toolText(text: string, expanded = false) {
	const component = expanded ? new Text(text, 0, 0) : new TruncatedText(text, 0, 0);
	return {
		invalidate: () => component.invalidate(),
		render: (width: number) => width >= 2 ? component.render(width) : width === 1 ? ["…"] : [],
	};
}

// Preserve SGR colors, but not embedded newlines or cursor controls.
export function singleLine(text: string): string {
	return text.replace(/\x1b(?!\[[0-9;:]*m)|[\x00-\x1a\x1c-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu, " ").trim();
}

/** For externally supplied labels and values. The view owns their styling. */
export function plainLine(text: string): string {
	return singleLine(stripTerminalSequences(text));
}

/** Fixed terminal columns, not JS string length. Input may contain SGR colors. */
export function cell(text: string, width: number, align: "left" | "right" = "left"): string {
	if (width <= 0) return "";
	if (align === "left") return truncateToWidth(text, width, "…", true);
	const value = truncateToWidth(text, width, "…");
	return " ".repeat(Math.max(0, width - visibleWidth(value))) + value;
}

/** Right-align a value after a flexible label. By default keep the value
 * on tiny screens. Set minLeft to drop the value (e.g. a hint) instead. */
export function pair(left: string, right: string, width: number, minLeft = 0): string {
	const room = width - visibleWidth(right) - 1;
	if (minLeft && room < minLeft) return truncateToWidth(left, width, "…");
	if (room < 1) return cell(right, width);
	return cell(left, room) + " " + right;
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

/** A comparison, not a percent. A tiny positive value still gets a mark,
 * a measured zero gets an empty track and missing data gets no track. */
export function relativeBar(theme: Theme, color: ThemeColor, value: number | undefined, peak: number, width: number) {
	if (width <= 0) return "";
	if (value === undefined) return " ".repeat(width);
	const ratio = peak > 0 ? Math.min(1, Math.max(0, value / peak)) : 0;
	const count = Math.round(ratio * width);
	const fill = count ? "━".repeat(count) : ratio ? "╸" : "";
	return theme.fg(color, fill) + theme.fg("borderMuted", "·".repeat(width - fill.length));
}

export function viewport(length: number, offset: number, height: number) {
	const size = Math.max(0, height);
	const start = Math.max(0, Math.min(offset, length - size));
	return { start, end: Math.min(length, start + size) };
}

/** Leave the entire viewer, even from a nested preview. Never intercept editor input. */
export function quitPanel(data: string) {
	return matchesKey(data, "q") || matchesKey(data, "ctrl+c");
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

/** The caller owns wrapping, selection and scroll bounds. */
export function navStep(command: ReturnType<typeof navigation>, page: number): number {
	switch (command) {
		case "up": return -1;
		case "down": return 1;
		case "pageUp": return -page;
		case "pageDown": return page;
		default: return 0;
	}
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

interface ReportPage {
	rows: string[];
	/** Pin a column heading as its table scrolls. Indices are zero-based, end exclusive. */
	headers?: { index: number; end: number }[];
	/** First row of each record, so toggling details can keep the same record visible. */
	anchors?: number[];
}

function pinnedHeader(view: ReportPage, start: number, height: number) {
	if (height < 2) return;
	return view.headers?.find(h => h.index < start && start + 1 < h.end);
}

function keepRecord(old: ReportPage, view: ReportPage, offset: number, oldHeight: number, height: number) {
	if (!old.anchors || !view.anchors) return offset;
	const first = offset + (pinnedHeader(old, offset, oldHeight) ? 1 : 0);
	const index = old.anchors.findLastIndex(row => row <= first);
	const row = view.anchors[index];
	if (row === undefined) return offset;
	const header = height > 1 && view.headers?.some(h => row > h.index && row < h.end);
	return header ? row - 1 : row;
}

interface Report {
	width: number;
	maxRows?: number;
	title(): string;
	rows(theme: Theme, width: number): string[] | ReportPage;
	/** Immutable identity changing when report data changes (not on scroll). */
	revision?(): unknown;
	actions?: readonly { key: KeyId; label: string; run(): void }[];
}

/** Read-only reports share scrolling, key handling, framing and invalidation.
 * No global listeners. Editors keep their own focus and submission semantics. */
export async function showReport(ctx: ExtensionCommandContext, report: Report) {
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let offset = 0, page = 1, dirty = false;
		let cached: (ReportPage & { width: number; revision: unknown }) | undefined;
		return {
			invalidate() { dirty = true; },
			handleInput(data) {
				const command = navigation(data, keys);
				if (command === "cancel" || command === "confirm" || quitPanel(data)) return done();
				const step = navStep(command, cached?.headers?.length ? Math.max(1, page - 1) : page);
				if (step) offset += step;
				else if (matchesKey(data, "home")) offset = 0;
				else if (matchesKey(data, "end")) offset = Infinity;
				else {
					const action = report.actions?.find(item => matchesKey(data, item.key));
					if (!action) return;
					action.run();
					dirty = true;
				}
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type !== "wheel" || !event.wheelDelta) return;
				offset += event.wheelDelta;
				return { handled: true, render: true };
			},
			render(width) {
				if (width <= 0) return [];
				const height = Math.max(1, tui.terminal.rows - 2);
				const framed = width >= 8 && height >= 4;
				const inner = framed ? width - 4 : width;
				const previous = cached;
				const revision = report.revision?.();
				if (dirty || !cached || cached.width !== inner || cached.revision !== revision) {
					dirty = false;
					const view = report.rows(theme, inner);
					cached = { width: inner, revision, ...(Array.isArray(view) ? { rows: view } : view) };
				}
				const { rows, headers } = cached;
				const divider = framed && height >= 12 && !!headers;
				const capacity = Math.min(report.maxRows ?? Infinity, framed ? height - (divider ? 4 : 3) : height);
				if (previous && previous !== cached && previous.revision === revision) {
					offset = keepRecord(previous, cached, offset, page, capacity);
				}
				page = capacity;
				const { start, end } = viewport(rows.length, offset, page);
				offset = start;
				const body = rows.slice(start, end);
				const pin = pinnedHeader(cached, start, page);
				if (pin) body[0] = rows[pin.index];
				if (!framed) return body.map(line => truncateToWidth(line, width, "…"));
				const more = rows.length > page;
				if (divider) body.push(theme.fg("borderMuted", "─".repeat(inner)));
				const controls = (report.actions ?? []).map(action => action.key + " " + action.label);
				const hints = [
					...(more ? [`${start + 1}–${end}/${rows.length}`, "↑↓ scroll", "PgUp/PgDn"] : []),
					...controls, "Esc close",
				];
				const full = hints.join("   ");
				const short = [...(more ? ["↑↓"] : []), ...controls, "Esc"].join(" · ");
				const hint = theme.fg("muted", visibleWidth(full) + 1 <= inner ? " " + full :
					visibleWidth(short) <= inner ? short : "↑↓ · Esc");
				return panel({ theme, width, title: report.title(), body, hint });
			},
		};
	}, { overlay: true, overlayOptions: { anchor: "center", width: report.width, margin: 1 } });
}
