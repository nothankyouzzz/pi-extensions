import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionInfo } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { customRoot, projectSessions } from "./scope.ts";
import { sessionFiles } from "@nothankyouzzz/pi-kit/session-files";
import { Type } from "typebox";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { visibleMessage } from "./history.ts";
import { createSearchPanel } from "./search-ui.ts";
import { offerSettings, sessionTool, showError, sessionGuard } from "@nothankyouzzz/pi-kit/extension";
import { excerpt, formatTime, sanitizeLine } from "./text.ts";

export const SEARCH_AGENT_FLAG = "history-search-agent";
export const SEARCH_AGENT_TOOL = "history_search_sessions";
export const SEARCH_RESULT_LIMIT = 40;
export const SEARCH_TEXT_LIMIT = 12;
export const MAX_SEARCH_LIMIT = 50;

const DEFAULT_MAX_SESSIONS = 200;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const AGENT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const SNIPPET_CHARS = 140;
const CHUNK_BYTES = 64 * 1024;

export interface SearchableSession {
	path: string;
	id?: string;
	cwd?: string;
	modified?: number | Date;
}

export interface SessionSearchHit {
	path: string;
	entryId: string;
	role: "user" | "assistant";
	timestamp?: number;
	snippet: string;
	sessionId?: string;
	cwd?: string;
}

export interface CitedMessage {
	entryId: string;
	role: "user" | "assistant";
	timestamp?: number;
	text: string;
}

export interface SessionSearchResult {
	query: string;
	hits: SessionSearchHit[];
	filesScanned: number;
	filesSkipped: number;
	bytesScanned: number;
	limited: boolean;
	truncated: boolean;
}

export interface SessionSearchOptions {
	query: string;
	limit?: number;
	signal?: AbortSignal;
	maxSessions?: number;
	maxFileBytes?: number;
	maxTotalBytes?: number;
	maxLineBytes?: number;
}

type FileInfo = Pick<SessionInfo, "path" | "cwd" | "id" | "modified">;
export interface SearchDeps {
	list(cwd: string, sessionDir?: string, signal?: AbortSignal): Promise<FileInfo[]>;
	listAll(sessionDir?: string, signal?: AbortSignal): Promise<FileInfo[]>;
}

export const defaultSearchDeps: SearchDeps = {
	list: async (cwd, dir, signal) => dir ? sessionFiles(dir, DEFAULT_MAX_SESSIONS + 1, { cwd, signal }) : [],
	listAll: (dir, signal) => sessionFiles(dir ?? join(getAgentDir(), "sessions"), DEFAULT_MAX_SESSIONS + 1,
		{ projectFolders: !dir, signal }),
};

const abortError = () => new DOMException("Search cancelled.", "AbortError");
const isAbort = (error: unknown) => error instanceof Error && error.name === "AbortError";
const throwIfAborted = (signal?: AbortSignal) => { if (signal?.aborted) throw abortError(); };
const errorText = (error: unknown) => sanitizeLine(error instanceof Error ? error.message : "Unexpected error.").trim() || "Unexpected error.";
const timeOf = (value: number | Date | undefined) => value instanceof Date ? value.getTime() : typeof value === "number" ? value : 0;

interface LineLimits { maxBytes: number; maxLineBytes: number; signal?: AbortSignal }

/** Read one JSONL file in bounded UTF-8 chunks. The callback may return false to stop. */
async function readJsonLines(path: string, onLine: (line: string) => boolean | void, limits: LineLimits) {
	throwIfAborted(limits.signal);
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	let bytes = 0, truncated = false, stopped = false;
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("Not a session file.");
		throwIfAborted(limits.signal);
		const cap = Math.max(0, Math.min(limits.maxBytes, stat.size));
		const cut = stat.size > cap;
		truncated = cut;
		const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, cap)));
		const decoder = new TextDecoder("utf-8");
		// Preserve the newest turns of oversized sessions, not their oldest prefix.
		const start = stat.size - cap;
		let line = "", lineBytes = 0, skipping = cut;
		if (cut && cap) {
			const prefix = Buffer.alloc(1);
			await handle.read(prefix, 0, 1, start - 1);
			skipping = prefix[0] !== 10;
		}
		const append = (part: string) => {
			if (skipping || !part) return;
			const size = Buffer.byteLength(part);
			if (lineBytes + size > limits.maxLineBytes) {
				line = ""; lineBytes = 0; skipping = true; truncated = true;
				return;
			}
			line += part; lineBytes += size;
		};
		const feed = (text: string) => {
			let pos = 0;
			while (pos < text.length && !stopped) {
				const nl = text.indexOf("\n", pos);
				if (nl < 0) { append(text.slice(pos)); break; }
				append(text.slice(pos, nl));
				if (!skipping) {
					const complete = line.endsWith("\r") ? line.slice(0, -1) : line;
					line = ""; lineBytes = 0;
					if (complete.trim() && onLine(complete) === false) stopped = true;
				} else { line = ""; lineBytes = 0; skipping = false; }
				pos = nl + 1;
			}
		};
		let remaining = cap;
		while (remaining > 0 && !stopped) {
			throwIfAborted(limits.signal);
			const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, remaining), start + bytes);
			if (!bytesRead) break;
			bytes += bytesRead; remaining -= bytesRead;
			feed(decoder.decode(chunk.subarray(0, bytesRead), { stream: true }));
		}
		if (!stopped) {
			feed(decoder.decode());
			if (!skipping && line.trim()) {
				const complete = line.endsWith("\r") ? line.slice(0, -1) : line;
				if (complete.trim()) onLine(complete);
			}
		}
	} finally { await handle.close(); }
	return { bytes, truncated, stopped };
}

/** Search visible user/assistant text in saved JSONL files, newest sessions and entries first. */
export async function searchSessionFiles(sessions: readonly SearchableSession[], options: SessionSearchOptions): Promise<SessionSearchResult> {
	const query = sanitizeLine(options.query).trim();
	if (!query) throw new TypeError("query must not be blank.");
	const needle = query.toLowerCase();
	const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(options.limit ?? SEARCH_RESULT_LIMIT)));
	const maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
	const maxFileBytes = Math.max(1, Math.trunc(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
	const maxTotalBytes = Math.max(0, Math.trunc(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES));
	const maxLineBytes = Math.max(64, Math.trunc(options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES));
	const signal = options.signal;
	throwIfAborted(signal);
	const ordered = [...sessions].sort((a, b) => timeOf(b.modified) - timeOf(a.modified) || b.path.localeCompare(a.path));
	const selected = ordered.slice(0, maxSessions);
	let limited = ordered.length > selected.length;
	let truncated = false, filesScanned = 0, filesSkipped = 0, bytesScanned = 0;
	const hits: SessionSearchHit[] = [];
	for (let i = 0; i < selected.length; i++) {
		throwIfAborted(signal);
		if (hits.length >= limit) { limited = true; break; }
		if (bytesScanned >= maxTotalBytes) { limited = true; truncated = true; break; }
		const session = selected[i];
		const room = limit - hits.length;
		const found: SessionSearchHit[] = [];
		let matches = 0;
		try {
			const stream = await readJsonLines(session.path, line => {
				let entry: unknown;
				try { entry = JSON.parse(line); } catch { return; }
				if (!entry || typeof entry !== "object" || (entry as { type?: unknown }).type !== "message") return;
				const record = entry as { id?: unknown; timestamp?: unknown; message?: unknown };
				if (typeof record.id !== "string" || !record.id) return;
				const visible = visibleMessage(record.message);
				if (!visible || !visible.text.toLowerCase().includes(needle)) return;
				matches++;
				const time = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
				const hit: SessionSearchHit = {
					path: session.path, entryId: record.id, role: visible.role,
					snippet: excerpt(visible.text, query, SNIPPET_CHARS),
					...(Number.isFinite(time) ? { timestamp: time } : {}),
					...(session.id ? { sessionId: session.id } : {}),
					...(session.cwd ? { cwd: session.cwd } : {}),
				};
				if (found.length >= room) found.shift();
				found.push(hit);
			}, { maxBytes: Math.min(maxFileBytes, maxTotalBytes - bytesScanned), maxLineBytes, signal });
			bytesScanned += stream.bytes;
			if (stream.truncated) truncated = true;
			filesScanned++;
			if (matches > found.length) limited = true;
			for (let k = found.length - 1; k >= 0; k--) hits.push(found[k]);
			if (hits.length >= limit) {
				if (i + 1 < selected.length) limited = true;
				break;
			}
		} catch (error) {
			if (isAbort(error) || signal?.aborted) throw isAbort(error) ? error : abortError();
			filesSkipped++;
		}
	}
	return { query, hits, filesScanned, filesSkipped, bytesScanned, limited, truncated };
}

/** Read one cited entry from disk without loading or rewriting the session. */
export async function readCitedMessage(path: string, entryId: string, options: { signal?: AbortSignal; maxFileBytes?: number; maxLineBytes?: number } = {}): Promise<CitedMessage | undefined> {
	let cited: CitedMessage | undefined;
	try {
		await readJsonLines(path, line => {
			let entry: unknown;
			try { entry = JSON.parse(line); } catch { return; }
			if (!entry || typeof entry !== "object" || (entry as { type?: unknown }).type !== "message") return;
			const record = entry as { id?: unknown; timestamp?: unknown; message?: unknown };
			if (record.id !== entryId) return;
			const visible = visibleMessage(record.message);
			if (visible) {
				const time = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
				cited = { entryId, role: visible.role, text: visible.text, ...(Number.isFinite(time) ? { timestamp: time } : {}) };
			}
			return false;
		}, {
			maxBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
			maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
			signal: options.signal,
		});
	} catch (error) {
		if (isAbort(error) || options.signal?.aborted) throw isAbort(error) ? error : abortError();
		return undefined;
	}
	return cited;
}

function parseSearchArgs(args: string): { allProjects: boolean; query: string } | { error: string } {
	const value = sanitizeLine(args).trim();
	if (!value) return { error: "Usage: /recall [--all] <literal text>" };
	const allProjects = /^--all(?:\s|$)/.test(value);
	const query = (allProjects ? value.slice(5) : value).trim();
	if (!query) return { error: "Usage: /recall [--all] <literal text>" };
	if (query.length > 500) return { error: "Search text is too long (max 500 characters)." };
	return { allProjects, query };
}

function output(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(`${message}\n`);
	else process.stderr.write(`${message}\n`);
}

export function formatSearchReport(result: SessionSearchResult, allProjects = false): string {
	const count = result.hits.length;
	const lines = [`Search · ${count} ${count === 1 ? "match" : "matches"} for "${sanitizeLine(result.query).trim()}" in ${allProjects ? "all projects" : "this project"} (newest first)`];
	if (!count) lines.push("No matching visible user or assistant messages in saved sessions.");
	for (const hit of result.hits) {
		const time = formatTime(hit.timestamp);
		lines.push(`[${sanitizeLine(hit.entryId).trim()}] ${hit.role === "user" ? "User" : "Assistant"}${time ? ` ${time}` : ""} — ${hit.snippet}`);
		lines.push(`  ${allProjects && hit.cwd ? sanitizeLine(hit.cwd).trim() + " · " : ""}${sanitizeLine(hit.path).trim()}`);
	}
	if (result.limited || result.truncated || result.filesSkipped) {
		const notes = [
			`${count} result${count === 1 ? "" : "s"} shown`,
			result.filesSkipped ? `${result.filesSkipped} file(s) skipped` : "",
			result.truncated ? "some session data truncated" : "",
			result.limited ? "more matches may exist" : "",
		].filter(Boolean);
		lines.push(`… Bounds applied: ${notes.join(", ")}. Narrow the text to find older matches.`);
	}
	return lines.join("\n");
}

const agentSearchParameters = Type.Object({
	query: Type.String({ minLength: 1, maxLength: 500, description: "Literal text to find, case-insensitive. Regex characters are ordinary text." }),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum hits to return (default 8). Newest sessions and messages first." })),
}, { additionalProperties: false });

function jsonResult(data: unknown, isError = false) {
	const result: { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean } = {
		content: [{ type: "text", text: JSON.stringify(data) }], details: undefined,
	};
	if (isError) result.isError = true;
	return result;
}
const errorResult = (message: string) => jsonResult({ error: sanitizeLine(message).trim() }, true);

export function registerSearch(pi: ExtensionAPI, deps: SearchDeps = defaultSearchDeps) {
	if (isWorker()) return;
	let active: { close(): void } | undefined;
	const closeActive = () => { active?.close(); active = undefined; };
	const guard = sessionGuard(pi, closeActive);
	const STALE_SEARCH = "Saved session search was cancelled.";

	pi.registerFlag?.(SEARCH_AGENT_FLAG, {
		description: "Let the agent search visible user and assistant text in this project's saved sessions",
		type: "boolean", default: false,
	});
	let agentRegistered = false;
	const agentOptedIn = () => pi.getFlag?.(SEARCH_AGENT_FLAG) === true;
	const ensureAgentTool = () => {
		if (agentRegistered) return;
		agentRegistered = true;
		pi.registerTool({
			name: SEARCH_AGENT_TOOL,
			defaultActive: agentOptedIn(),
			label: "Search project sessions",
			description: "Search visible user and assistant text in this project's saved sessions only. Literal, case-insensitive substring matching. Newest sessions and messages first. Excludes hidden thinking, tool calls and results, shell entries, summaries and extension messages. Returns citations with the stable session path and entry id plus a short snippet. Never reads other projects or modifies sessions.",
			promptSnippet: "Search this project's saved sessions for visible user or assistant text",
			parameters: agentSearchParameters,
			executionMode: "sequential",
			async execute(_callId, args, signal, _onUpdate, ctx) {
				signal?.throwIfAborted();
				const raw = sanitizeLine(args.query).trim();
				if (!raw) return errorResult("query must not be blank.");
				if (raw.length > 500) return errorResult("query is too long (max 500 characters).");
				const limit = Math.max(1, Math.min(20, Math.trunc(args.limit ?? 8)));
				const stamp = guard(ctx);
				if (!stamp) return errorResult(STALE_SEARCH);
				const live = stamp.current;
				const cancelled = () => !!signal?.aborted || !!stamp.signal?.aborted;
				try {
					const sessionDir = ctx.sessionManager.getSessionDir?.();
					const listed = await deps.list(stamp.cwd, sessionDir, signal);
					if (cancelled()) throw abortError();
					if (!live()) return errorResult(STALE_SEARCH);
					const sessions = projectSessions(listed, stamp.cwd);
					const result = await searchSessionFiles(sessions, {
						query: raw, limit, signal, maxTotalBytes: AGENT_MAX_TOTAL_BYTES,
					});
					if (cancelled()) throw abortError();
					if (!live()) return errorResult(STALE_SEARCH);
					return jsonResult({
						query: raw, scope: "current-project",
						shown: result.hits.length, limited: result.limited, truncated: result.truncated,
						skippedFiles: result.filesSkipped,
						hits: result.hits.map(hit => ({
							path: hit.path, entryId: hit.entryId, role: hit.role,
							...(hit.timestamp !== undefined ? { timestamp: new Date(hit.timestamp).toISOString() } : {}),
							...(hit.sessionId !== undefined ? { sessionId: hit.sessionId } : {}),
							snippet: hit.snippet,
						})),
					});
				} catch (error) {
					if (isAbort(error) || cancelled()) throw isAbort(error) ? error : abortError();
					if (!live()) return errorResult(STALE_SEARCH);
					return errorResult(`Could not search saved sessions: ${errorText(error)}`);
				}
			},
		});
	};
	const access = sessionTool(pi, SEARCH_AGENT_TOOL, "Search saved sessions",
		"Let the agent read matching visible messages and session paths from other saved conversations in this project.", ensureAgentTool, agentOptedIn);
	offerSettings(pi, { id: "history", category: "context", items: () => [access()] });
	const fromFlag = () => { if (agentOptedIn()) ensureAgentTool(); };
	pi.on("session_start", fromFlag);
	fromFlag();

	pi.registerCommand("recall", {
		description: "Search visible text across this project's saved sessions (/recall [--all] <literal>)",
		async handler(args, ctx) {
			const parsed = parseSearchArgs(args);
			if ("error" in parsed) return output(ctx, parsed.error, "warning");
			const { allProjects, query } = parsed;
			if (active) return output(ctx, "A search view is already open.", "warning");
			const stamp = guard(ctx);
			if (!stamp) return;
			const { signal, current: live } = stamp;
			const cancelled = () => !!signal?.aborted;
			if (allProjects) {
				if (!ctx.hasUI) return output(ctx, "/recall --all needs a confirmation dialog. Run it in the Pi TUI or RPC mode.", "warning");
				let confirmed = false;
				try {
					confirmed = await ctx.ui.confirm(
						"Search all projects?",
						`Search saved sessions from every project for visible user and assistant text matching "${sanitizeLine(query)}"?\nOther project session files are read only after you confirm. Results show snippets and citations; sessions are never changed.`,
						signal ? { signal } : undefined,
					);
				} catch (error) {
					if (!live()) return;
					if (isAbort(error) || cancelled()) return output(ctx, "Search cancelled.", "warning");
					return output(ctx, `Search cancelled: ${errorText(error)}`, "error");
				}
				if (!live()) return;
				if (cancelled()) return output(ctx, "Search cancelled.", "warning");
				if (!confirmed) return output(ctx, "Search cancelled. No other projects were read.", "info");
			}
			const isTui = ctx.mode === "tui" && ctx.hasUI;
			let result: SessionSearchResult;
			try {
				const manager = ctx.sessionManager;
				const listed = allProjects
					? await deps.listAll(customRoot(manager), signal)
					: await deps.list(stamp.cwd, manager.getSessionDir?.(), signal);
				if (!live()) return;
				signal?.throwIfAborted();
				result = await searchSessionFiles(allProjects ? listed : projectSessions(listed, stamp.cwd), {
					query, limit: isTui ? SEARCH_RESULT_LIMIT : SEARCH_TEXT_LIMIT, signal,
				});
			} catch (error) {
				if (!live()) return;
				if (isAbort(error) || cancelled()) return output(ctx, "Search cancelled.", "warning");
				if (isTui) return showError(ctx, { title: "Recall", summary: "Could not search saved sessions.",
					recovery: "Check session folder access, or use /history on this branch.", error });
				return output(ctx, `Search failed: ${errorText(error)}`, "error");
			}
			if (!live()) return;
			if (cancelled()) return output(ctx, "Search cancelled.", "warning");
			if (!isTui) return output(ctx, formatSearchReport(result, allProjects));
			let opened: { close(): void } | undefined;
			try {
				await ctx.ui.custom<void>((tui, theme, keys, done) => {
					const component = createSearchPanel({
						hits: result.hits, query: result.query, allProjects,
						partial: result.limited || result.truncated || result.filesSkipped > 0, theme, keys,
						height: () => Math.max(1, tui.terminal.rows - 2),
						redraw: () => tui.requestRender(),
						done: () => { if (active === component) active = undefined; done(); },
						read: hit => readCitedMessage(hit.path, hit.entryId, { signal }),
					});
					opened = component;
					active = component;
					return component;
				}, { overlay: true, overlayOptions: { width: 100, margin: 1 } });
			} finally { if (active === opened) active = undefined; }
		},
	});
}
