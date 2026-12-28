import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { clipText, formatTime, sanitizeMessage as sanitize } from "@nothankyouzzz/pi-kit/extension";
import { visibleText } from "@nothankyouzzz/pi-kit/visible";

/** Bound the text kept for one scoped message selection. */
export const MAX_SELECTION_CHARS = 40_000;
export const ASK_QUOTE_CHARS = 8_000;
export const ASK_QUESTION = "Explain this selection.";

export type SelectionRole = "user" | "assistant";

export interface VisibleMessage {
	id: string;
	role: SelectionRole;
	text: string;
	timestamp?: number;
	truncated: boolean;
}

export interface SelectionInput {
	text: string;
	label?: string;
	role?: SelectionRole;
	timestamp?: number;
	truncated?: boolean;
}

export interface TextSelection extends SelectionInput {
	startLine?: number;
	endLine?: number;
	totalLines?: number;
}

export { clipText, formatTime, sanitize };

export function roleLabel(role: SelectionRole): string {
	return role === "user" ? "User" : "Assistant";
}

/** One-line excerpt bounded by characters, never splitting a surrogate pair. */
export function excerpt(text: string, maxChars = 160): string {
	const line = text.replace(/\s+/g, " ").trim();
	if (line.length <= maxChars) return line;
	return clipText(line, Math.max(8, maxChars)).text + "…";
}

/** Bound raw text before sanitizing so a huge patch cannot dominate a selection. */
function clippedText(raw: string): { text: string; truncated: boolean } {
	const bounded = clipText(raw, MAX_SELECTION_CHARS * 2);
	const clean = sanitize(bounded.text);
	const clipped = clipText(clean, MAX_SELECTION_CHARS);
	return { text: clipped.text, truncated: clipped.truncated || bounded.truncated };
}

/** Visible user and assistant text on the active branch, oldest first.
 * Hidden thinking, tool payloads, summaries and custom entries are excluded. */
export function indexMessages(branch: readonly SessionEntry[]): VisibleMessage[] {
	const messages: VisibleMessage[] = [];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const visible = visibleText(entry.message);
		if (!visible) continue;
		const text = sanitize(visible.text);
		if (!text) continue;
		const time = Date.parse(entry.timestamp);
		const clipped = clipText(text, MAX_SELECTION_CHARS);
		messages.push({
			id: entry.id, role: visible.role, text: clipped.text, truncated: clipped.truncated,
			...(Number.isFinite(time) ? { timestamp: time } : {}),
		});
	}
	return messages;
}

/** Select a contiguous logical line range (zero-based, inclusive).
 * Whole-message selections omit line metadata. */
export function selectMessageLines(source: SelectionInput, start = 0, end = start): TextSelection {
	const lines = source.text.split("\n");
	const clamp = (value: number) => Math.max(0, Math.min(lines.length - 1, Math.trunc(value)));
	const lo = clamp(Math.min(start, end));
	const hi = clamp(Math.max(start, end));
	const partial = lo > 0 || hi < lines.length - 1;
	return {
		text: lines.slice(lo, hi + 1).join("\n"),
		...(source.label ? { label: source.label } : {}),
		...(source.role ? { role: source.role } : {}),
		...(source.timestamp !== undefined ? { timestamp: source.timestamp } : {}),
		...(partial ? { startLine: lo + 1, endLine: hi + 1, totalLines: lines.length } : {}),
		...(source.truncated ? { truncated: true } : {}),
	};
}

/** Explicit text passed by command or typed/pasted into Pi's editor dialog. */
export function selectionFromText(raw: string): TextSelection | undefined {
	const { text, truncated } = clippedText(raw);
	if (!text) return undefined;
	return { text, ...(truncated ? { truncated: true } : {}) };
}

/** Visible message or displayed diff passed by another extension. */
export function selectionFromSource(source: { text: string; label: string }): TextSelection | undefined {
	const { text, truncated } = clippedText(source.text);
	if (!text) return undefined;
	const label = clipText(sanitize(source.label).replace(/\s+/g, " "), 120).text.trim();
	return { text, ...(label ? { label } : {}), ...(truncated ? { truncated: true } : {}) };
}

export function selectionLabel(selection: { label?: string; role?: SelectionRole }): string {
	return selection.label || (selection.role ? roleLabel(selection.role) : "Selected text");
}

/** Markdown blockquote for quoting or asking. Only fills text; callers never send it. */
export function quoteSelection(selection: TextSelection): string {
	const details: string[] = [];
	const time = formatTime(selection.timestamp);
	if (time) details.push(time);
	if (selection.startLine !== undefined && selection.endLine !== undefined) {
		details.push(selection.startLine === selection.endLine
			? `line ${selection.startLine} of ${selection.totalLines ?? selection.startLine}`
			: `lines ${selection.startLine}–${selection.endLine} of ${selection.totalLines ?? selection.endLine}`);
	}
	if (selection.truncated) details.push("truncated");
	const header = `> **${selectionLabel(selection)}**${details.length ? ` · ${details.join(" · ")}` : ""}`;
	const body = selection.text.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n");
	return `${header}\n${body}`;
}

/** Append to an existing draft with the same spacing as /btw and /history. */
export function appendSelection(draft: string, selection: TextSelection): string {
	const quote = quoteSelection(selection);
	return draft ? `${draft}\n\n${quote}` : quote;
}

export function askPrompt(selection: TextSelection): string {
	const quote = clipText(quoteSelection(selection), ASK_QUOTE_CHARS);
	return quote.text + (quote.truncated ? "…" : "") + "\n\n" + ASK_QUESTION;
}

export function actionTitle(selection: TextSelection): string {
	const unit = selection.text.length === 1 ? "char" : "chars";
	return `Actions · ${selectionLabel(selection)} · ${selection.text.length} ${unit}`;
}

export type ParsedCommand =
	| { kind: "picker" }
	| { kind: "paste"; prefill: string }
	| { kind: "action"; action: "quote" | "copy" | "ask"; text: string }
	| { kind: "usage" };

export function parseCommand(args: string): ParsedCommand {
	const match = /^\s*(\S+)(?:\s+([\s\S]*))?$/.exec(args);
	if (!match) return { kind: "picker" };
	const command = match[1].toLowerCase();
	const rest = match[2] ?? "";
	if (command === "paste") return { kind: "paste", prefill: rest };
	if (command === "quote" || command === "copy" || command === "ask") {
		return { kind: "action", action: command, text: rest };
	}
	return { kind: "usage" };
}
