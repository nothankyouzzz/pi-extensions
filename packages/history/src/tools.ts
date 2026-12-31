import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { jsonResult } from "@nothankyouzzz/pi-kit/extension";
import { Type, type Static } from "typebox";
import {
	countHistory,
	indexBranch,
	readHistoryEntry,
	readOffset,
	roleLabel,
	searchHistory,
	visibleMessage,
	type RoleFilter,
} from "./history.ts";
import { excerpt, formatTime, sanitizeLine } from "./text.ts";

const strict = { additionalProperties: false };

const role = Type.Unsafe<RoleFilter>({
	type: "string", enum: ["all", "user", "assistant"], description: "Restrict results to user or assistant messages. Default all.",
});

export const searchParameters = Type.Object({
	query: Type.String({
		minLength: 1,
		maxLength: 500,
		description: "Literal text to find, case-insensitive. Regex characters are ordinary text.",
	}),
	role: Type.Optional(role),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Matching entries to skip, newest first." })),
	bookmarked: Type.Optional(Type.Boolean({ description: "Only bookmarked messages." })),
	limit: Type.Optional(Type.Integer({
		minimum: 1,
		maximum: 20,
		description: "Maximum hits to return (default 8). Results are newest first.",
	})),
}, strict);
export type SearchInput = Static<typeof searchParameters>;

export const readParameters = Type.Object({
	id: Type.String({
		minLength: 1,
		maxLength: 128,
		description: "Stable entry id returned by context_search.",
	}),
	offset: Type.Optional(Type.Integer({
		minimum: 0,
		description: "Character offset into the message (default 0).",
	})),
	limit: Type.Optional(Type.Integer({
		minimum: 1,
		maximum: 12_000,
		description: "Maximum characters to return (default 4000, at most 12000).",
	})),
}, strict);
export type ReadInput = Static<typeof readParameters>;

const count = Type.Integer(), string = Type.String();
const page = { role: string, id: string, timestamp: Type.Optional(string), bookmarked: Type.Boolean(),
	truncated: Type.Optional(Type.Boolean()) };

function timestampIso(timestamp: number | undefined) {
	return timestamp === undefined ? undefined : new Date(timestamp).toISOString();
}

function errorResult(message: string) {
	return jsonResult({ error: sanitizeLine(message).trim() }, true);
}

/** Search and read only the active branch. Every call rebuilds the branch-local
 * index so switching branches or adding messages cannot leave stale results. */
export function registerContextTools(pi: ExtensionAPI) {
	pi.registerTool<typeof searchParameters>({
		name: "context_search",
		label: "Search history",
		description: "Search visible user and assistant text on the active conversation branch, including original messages before compaction. Literal, case-insensitive substring matching. Newest first. Excludes hidden thinking, signatures, tool calls and results, shell entries, summaries and extension messages. Returns bounded snippets. Use context_read with the hit id and its readOffset as offset for a focused excerpt.",
		promptSnippet: "Search earlier user and assistant messages in this conversation",
		promptGuidelines: ["When an earlier decision is missing from context, use context_search then context_read on this branch before asking the user to repeat it."],
		parameters: searchParameters,
		outputSchema: Type.Object({ query: string, role: string, total: count, shown: count, newestFirst: Type.Boolean(),
			hits: Type.Array(Type.Object({ ...page, snippet: string, readOffset: count })), nextOffset: Type.Optional(count) }),
		executionMode: "sequential",
		async execute(_callId, args, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const query = sanitizeLine(args.query).trim();
			if (!query) return errorResult("query must not be blank.");
			const limit = Math.max(1, Math.min(20, Math.trunc(args.limit ?? 8)));
			const roleFilter: RoleFilter = args.role ?? "all";
			const index = indexBranch(ctx.sessionManager.getBranch());
			const offset = args.offset ?? 0;
			const { total, entries } = searchHistory(index, { query, role: roleFilter, limit, offset, bookmarked: args.bookmarked });
			return jsonResult({
				query,
				role: roleFilter,
				total,
				shown: entries.length,
				newestFirst: true,
				hits: entries.map(entry => ({
					id: entry.id,
					role: entry.role,
					...(entry.timestamp !== undefined ? { timestamp: timestampIso(entry.timestamp) } : {}),
					snippet: excerpt(entry.text, query, 180),
					readOffset: readOffset(entry, query),
					bookmarked: index.bookmarks.has(entry.id),
					...(entry.truncated ? { truncated: true } : {}),
				})),
				...(total > offset + entries.length ? { nextOffset: offset + entries.length,
					hint: "Use context_read with a hit id and readOffset, or repeat context_search with offset=nextOffset." } : {}),
			});
		},
	});

	pi.registerTool<typeof readParameters>({
		name: "context_read",
		label: "Read history message",
		description: "Read one earlier user or assistant message by its stable entry id from context_search. Reads only the active conversation branch, returns sanitized visible text and is bounded per call. Page with offset and limit for long messages.",
		promptSnippet: "Read an earlier message by its stable history entry id",
		parameters: readParameters,
		outputSchema: Type.Object({ ...page, text: string, offset: count, limit: count, chars: count, indexedChars: count, hasMore: Type.Boolean() }),
		executionMode: "sequential",
		async execute(_callId, args, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const id = sanitizeLine(args.id).trim();
			const index = indexBranch(ctx.sessionManager.getBranch(), id);
			const entry = readHistoryEntry(index, id, { offset: args.offset, limit: args.limit });
			if (!entry) {
				return errorResult(`No message with id "${sanitizeLine(id)}" on the active branch. Use context_search to find current entry ids.`);
			}
			return jsonResult({
				id: entry.id,
				role: entry.role,
				...(entry.timestamp !== undefined ? { timestamp: timestampIso(entry.timestamp) } : {}),
				offset: entry.offset,
				limit: entry.limit,
				text: entry.text,
				chars: entry.chars,
				indexedChars: entry.indexedChars,
				hasMore: entry.hasMore,
				bookmarked: entry.bookmarked,
				...(entry.truncated ? {
					truncated: true,
					hint: "The history index keeps the first 100000 characters of this message.",
				} : {}),
			});
		},
	});

	// Keep all three Plan readers direct: switching exposure rewrites older tool declarations.
	pi.registerTool({
		name: "context_stats",
		outputSchema: Type.Object({ messages: count, user: count, assistant: count, bookmarked: count, truncatedEntries: count,
			excluded: Type.Array(string), oldest: Type.Optional(string), newest: Type.Optional(string) }),
		label: "History stats",
		description: "Count searchable user and assistant messages on the active branch, including before compaction.",
		promptSnippet: "Count searchable messages on the active conversation branch",
		parameters: Type.Object({}, strict),
		executionMode: "sequential",
		async execute(_callId, _args, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const index = indexBranch(ctx.sessionManager.getBranch());
			const counts = countHistory(index, "");
			const first = index.entries[0];
			const last = index.entries.at(-1);
			return jsonResult({
				messages: counts.all,
				user: counts.user,
				assistant: counts.assistant,
				bookmarked: counts.bookmarked,
				truncatedEntries: index.entries.filter(entry => entry.truncated).length,
				...(first?.timestamp !== undefined ? { oldest: timestampIso(first.timestamp) } : {}),
				...(last?.timestamp !== undefined ? { newest: timestampIso(last.timestamp) } : {}),
				excluded: ["thinking", "signatures", "tool calls", "tool results", "shell entries", "summaries", "extensions"],
			});
		},
	});
}

/** Used by the non-TUI command path. Keeps output short and readable. */
export function textReport(index: ReturnType<typeof indexBranch>, query: string, limit = 12): string {
	const needle = sanitizeLine(query).trim();
	const { total, entries } = searchHistory(index, { query: needle, limit });
	const noun = total === 1 ? "match" : "matches";
	const header = needle
		? `History · ${total} ${noun} for "${needle}" (newest first)`
		: `History · ${total} message${total === 1 ? "" : "s"} on the active branch (newest first)`;
	const lines = [header];
	if (!total) {
		lines.push(needle ? "No matching user or assistant messages on the active branch." : "No user or assistant messages on the active branch yet.");
		return lines.join("\n");
	}
	for (const entry of entries) {
		const time = formatTime(entry.timestamp);
		const bookmarked = index.bookmarks.has(entry.id) ? " ★" : "";
		lines.push(`[${entry.id}] ${roleLabel(entry.role)}${time ? ` ${time}` : ""}${bookmarked} — ${excerpt(entry.text, needle, 160)}`);
	}
	if (total > entries.length) {
		lines.push(`… ${total - entries.length} more. Open /history in the terminal or use context_search.`);
	}
	return lines.join("\n");
}

// Keep the helper reachable for callers importing it directly in tests.
export { visibleMessage };
