import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

/** Keep the browser and tools useful on very large pasted messages without
 * turning a session into an unbounded in-memory copy. */
export const MAX_ENTRY_CHARS = 100_000;

export { clipText, formatTime, sanitizeMessage as sanitize } from "@nothankyouzzz/pi-kit/extension";

/** Single-line input and labels. Newlines and terminal controls become spaces. */
export function sanitizeLine(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\p{Bidi_Control}\u2028\u2029]/gu, "")
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
}

export function normalizeQuery(query: string): string {
	return sanitizeLine(query).trim().toLowerCase();
}

export function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** One-line excerpt around the first literal match, bounded by characters. */
export function excerpt(text: string, query: string, maxChars = 160): string {
	const line = collapse(text);
	if (!line) return "";
	const needle = collapse(query).toLowerCase();
	const found = needle ? line.toLowerCase().indexOf(needle) : -1;
	const size = Math.max(20, maxChars);
	if (line.length <= size) return line;
	const focus = found < 0 ? 0 : found;
	const start = Math.max(0, focus - Math.floor(size / 3));
	let end = Math.min(line.length, start + size);
	let slice = line.slice(start, end);
	if (start > 0) {
		let drop = 0;
		if (/^[\udc00-\udfff]/.test(slice)) drop = 1;
		slice = slice.slice(drop);
	}
	if (end < line.length && /[\ud800-\udbff]$/.test(slice)) slice = slice.slice(0, -1);
	return (start > 0 ? "…" : "") + slice + (end < line.length ? "…" : "");
}

/** A plain, one-line query for titles and text reports. */
export function printableQuery(query: string): string {
	return plainLine(sanitizeLine(query)).trim();
}
