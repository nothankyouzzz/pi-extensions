import { stripTerminalSequences } from "@earendil-works/pi-tui";

/** Multi-line message text: no terminal escapes, bidi overrides or raw C0/C1
 * controls. Newlines and indentation survive for readable previews. */
export function displayText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[\p{Bidi_Control}\u2028\u2029]/gu, "")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function sanitizeMessage(text: string): string {
	return displayText(text).trim();
}

/** Shorten without splitting a surrogate pair in the middle. */
export function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (maxChars <= 0) return { text: "", truncated: text.length > 0 };
	if (text.length <= maxChars) return { text, truncated: false };
	let end = maxChars;
	if (end > 0 && /[\ud800-\udbff]/.test(text[end - 1] ?? "")) end--;
	return { text: text.slice(0, end), truncated: true };
}

export function formatTime(timestamp: number | undefined): string {
	if (timestamp === undefined || !Number.isFinite(timestamp)) return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
