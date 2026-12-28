import { stripVTControlCharacters } from "node:util";
import { record } from "./types.ts";

export type TranscriptItem =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; id: string; name: string; args: Record<string, string | number>; output?: string;
		running: boolean; failed: boolean; durationMs?: number; diff?: string };

export interface TranscriptView {
	readonly entries: readonly TranscriptItem[];
	readonly dropped: number;
	readonly streaming: boolean;
	readonly thinking?: string;
}

// UI only. Never copy a session, provider payload or raw event to a WorkerInfo.
const maxItems = 80;
const maxText = 24_000;
const maxResult = 8_000;
const maxTotal = 192_000;

export function plain(text: string, limit = maxText) {
	const clipped = text.length > limit ? text.slice(0, limit) + "…" : text;
	return stripVTControlCharacters(clipped).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

/** Keep the same end of a long reply while it streams and when it settles. */
export function answerText(text: string) {
	return text.length > maxText ? "…" + plain(text.slice(-maxText)) : plain(text);
}

function textOf(content: unknown, limit: number) {
	if (typeof content === "string") return plain(content, limit);
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (!record(part) || part.type !== "text" || typeof part.text !== "string") continue;
		text += (text ? "\n" : "") + part.text.slice(0, limit + 1);
		if (text.length > limit) break;
	}
	return plain(text, limit);
}

// Opt into display fields, not arbitrary argument objects. In particular we
// don't feed edit instructions to Pi's renderer, which would reread the file.
function displayArgs(name: string, args: unknown) {
	const result: Record<string, string | number> = {};
	if (!record(args)) return result;
	const fields = name === "bash" || name === "powershell" ? ["command", "timeout"] :
		["read", "write", "edit", "ls", "grep", "find"].includes(name) ? ["path", "offset", "limit", "pattern", "glob"] : [];
	for (const key of fields) {
		const value = args[key];
		if (typeof value === "number") result[key] = value;
		else if (typeof value === "string") result[key] = plain(value, 1024);
	}
	return result;
}

function size(item: TranscriptItem) {
	if (item.kind !== "tool") return item.text.length;
	return item.name.length + item.id.length + JSON.stringify(item.args).length + (item.output?.length ?? 0) + (item.diff?.length ?? 0);
}

/** Recent, bounded, in-memory view of this worker's own turns, never fork history.
 * Finalized entries retain their identity so the TUI can reuse their renderers. */
export class Transcript implements TranscriptView {
	readonly entries: TranscriptItem[] = [];
	dropped = 0;
	streaming = false;
	thinking?: string;
	private chars = 0;

	private put(item: TranscriptItem, index = -1) {
		if (index < 0) this.entries.push(item);
		else {
			this.chars -= size(this.entries[index]);
			this.entries[index] = item;
		}
		this.chars += size(item);
		while (this.entries.length > maxItems || this.chars > maxTotal) {
			this.chars -= size(this.entries.shift()!);
			this.dropped++;
		}
	}

	message(value: unknown, assistantText: string) {
		if (!record(value)) return;
		if (value.role === "user") {
			const text = textOf(value.content, maxText).replace(/^Worker instruction:\n/, "");
			if (text) this.put({ kind: "user", text });
		} else if (value.role === "assistant") {
			this.streaming = false;
			if (typeof value.thinkingLevel === "string") this.thinking = plain(value.thinkingLevel, 24);
			if (assistantText.trim()) this.put({ kind: "assistant", text: answerText(assistantText) });
		}
	}

	tool(event: Record<string, unknown>, name: string) {
		if (typeof event.toolCallId !== "string" || event.parentToolCallId) return;
		const id = event.toolCallId.slice(0, 256);
		const start = event.type === "tool_execution_start";
		const index = start ? -1 : this.entries.findLastIndex(i => i.kind === "tool" && i.id === id);
		const previous = this.entries[index];
		const running = event.type !== "tool_execution_end";
		const result = running ? event.partialResult : event.result;
		const output = record(result) ? textOf(result.content, maxResult) : undefined;
		const diff = name === "edit" && record(result) && record(result.details) && typeof result.details.diff === "string"
			? plain(result.details.diff, maxResult) : undefined;
		this.put({
			kind: "tool", name: plain(name, 80), id, running, output, diff,
			args: previous?.kind === "tool" ? previous.args : displayArgs(name, event.args),
			failed: event.isError === true,
			durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
		}, index);
	}
}
