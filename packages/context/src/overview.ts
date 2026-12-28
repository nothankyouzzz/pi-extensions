import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { cell, pair } from "@nothankyouzzz/pi-kit/extension";
import type { Snapshot } from "./inspect.ts";
import { amount, share } from "./report.ts";

interface Segment {
	value: number;
	color: ThemeColor;
	mark: string;
}

// Round cumulative boundaries rather than each category. A tiny share may
// occupy no square, but its label and number are always present in the key.
function windowMap(theme: Theme, parts: Segment[], limit: number, columns: number, rows: number) {
	const size = columns * rows;
	const cells: string[] = [];
	let end = 0;
	for (const { value, color, mark } of parts) {
		end += value;
		const stop = Math.round(size * Math.min(1, end / limit));
		const glyph = theme.fg(color, mark);
		while (cells.length < stop) cells.push(glyph);
	}
	return Array.from({ length: rows }, (_, i) => cells.slice(i * columns, (i + 1) * columns).join(" "));
}

export function overviewLines(s: Snapshot, theme: Theme, width: number, height: number) {
	const { used, limit, free, enabled, threshold, reserve } = s.usage;
	const known = used !== null && limit !== null;
	const headroom = threshold !== null && used !== null ? threshold - used : null;
	const over = free !== null && free < 0;
	const past = headroom !== null && headroom < 0;
	const tone = over ? "error" : past ? "warning" : "accent";
	const dim = (str: string) => theme.fg("muted", str);
	const strong = (str: string) => theme.bold(theme.fg("text", str));
	const lines: string[] = [];
	if (known) {
		const title = theme.bold(theme.fg(tone, share(used / limit) + " used"));
		const total = amount(used) + " / " + amount(limit) + " tokens";
		const remaining = over ? theme.fg("error", amount(-free) + " over window")
			: theme.fg(past ? "warning" : "success", amount(free) + " free");
		const left = title + "   " + dim(total);
		if (visibleWidth(left) + visibleWidth(remaining) + 2 <= width) lines.push(pair(left, remaining, width));
		else {
			if (visibleWidth(title) + visibleWidth(remaining) + 1 <= width) lines.push(pair(title, remaining, width));
			else lines.push(title, remaining);
			if (visibleWidth(total) <= width) lines.push(dim(total));
			else lines.push(pair("Used", amount(used), width), pair("Window", amount(limit), width));
		}
	} else {
		const title = strong(used === null ? "Usage unknown" : amount(used) + " used");
		const capacity = dim("Window " + amount(limit));
		if (width >= visibleWidth(title) + visibleWidth(capacity) + 1) lines.push(pair(title, capacity, width));
		else lines.push(title, capacity);
	}

	const wide = known && width >= 57 && height >= 12;
	const gutter = 4;
	const minKey = width >= 68 ? 40 : 36;
	const cols = wide ? Math.min(20, Math.floor((width - minKey - gutter + 1) / 2)) : 0;
	const keyWidth = wide ? width - (2 * cols - 1) - gutter : width;
	const shares = limit !== null && keyWidth >= 34;
	const parts: Segment[] = [];
	const key: string[] = [];
	function row(label: string, value: number | null, color?: ThemeColor, mark = "■") {
		if (color && value !== null) parts.push({ value, color, mark });
		const marker = color ? theme.fg(color, mark) + " " : "  ";
		const pct = shares && limit !== null ? dim(cell(value === null ? "—" : share(value / limit), 8, "right")) : "";
		const n = theme.fg("text", amount(value));
		key.push(pair((keyWidth < 24 ? "" : marker) + label, n + pct, keyWidth));
	}

	// Do not pretend that estimates larger than Pi's reading fit into it.
	// In that case the map shows reported usage as one segment instead.
	const split = known && !over && s.gap !== null && s.gap >= 0;
	const count = s.tools.length - s.missing;
	const tools = s.missing ? `${count}/${s.tools.length}` : String(count);
	key.push(pair(strong("Estimates"), dim(shares ? "Tokens  Window" : "Tokens"), keyWidth));
	row("Messages " + dim(`(${amount(s.messages.total.count)})`), s.messages.total.tokens, split ? "mdLink" : undefined);
	row((keyWidth >= 40 ? "Tool definitions " : "Tools ") + dim(`(${tools})`),
		s.missing && !count ? null : s.definitions, split ? "success" : undefined);
	row("System prompt", s.system, split ? "syntaxString" : undefined);
	row(dim(s.missing ? "Partial subtotal" : "Subtotal"), s.estimate);
	if (s.gap !== null && s.gap < 0) row(theme.fg("warning", "Overestimate"), -s.gap);
	else if (s.gap !== null) row("Unattributed", s.gap, split ? "muted" : undefined, "□");
	key.push(theme.fg("borderMuted", "─".repeat(keyWidth)));
	if (!known) row("Remaining", null);
	else if (!split) row(strong("Used"), used, tone);
	else key.push(strong(past ? "Capacity" : "Remaining"));
	if (known && !over && headroom !== null && !past) {
		row(keyWidth >= 38 ? "Until auto-compact" : "Until compact", headroom, "muted", "·");
		row("Reserve", reserve, "accent", "▧");
	} else {
		if (free !== null && !over) row("Free", free, "muted", "·");
		if (enabled) row(past ? "Reserve target" : "Reserve", reserve);
	}

	const roomy = height >= 14 && width >= 34;
	if (roomy) lines.push("");
	if (wide) {
		const map = windowMap(theme, parts, limit, cols, key.length);
		key.forEach((text, i) => lines.push(map[i] + " ".repeat(gutter) + text));
	} else lines.push(...key);
	if (roomy) lines.push("");

	const perCell = wide ? limit / (cols * key.length) : 0;
	const scale = perCell >= 1 ? dim(`1 cell ≈ ${amount(Math.round(perCell))} tokens`) : "";
	const auto = threshold !== null && limit !== null
		? width < 32 ? pair("Compact at", strong(amount(threshold)), width)
			: dim("Auto-compact at ") + strong(amount(threshold)) + dim(` (${share(threshold / limit)})`)
		: dim("Auto-compact: ") + (enabled === false ? "off" : "unknown");
	if (past) lines.push(theme.fg("warning", pair("Over threshold", amount(-headroom), width)));
	if (used === null) lines.push(dim(width < 45 ? "Awaiting usage" : "Usage may be unknown until the next reply."));
	if (s.missing) lines.push(dim(`Excluded tool definitions: ${s.missing}`));
	lines.push(scale && visibleWidth(scale) + visibleWidth(auto) + 2 <= width ? pair(scale, auto, width) : auto);
	return lines;
}
