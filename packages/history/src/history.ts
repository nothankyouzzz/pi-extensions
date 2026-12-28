import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { visibleText } from "@nothankyouzzz/pi-kit/visible";
import { MAX_ENTRY_CHARS, clipText, formatTime, normalizeQuery, sanitize } from "./text.ts";

export const BOOKMARK_ENTRY = "pi-history:bookmark";

export type HistoryRole = "user" | "assistant";
export type RoleFilter = HistoryRole | "all";

export interface HistoryEntry {
	/** The stable SessionEntry id on the active branch. */
	id: string;
	role: HistoryRole;
	text: string;
	/** Only needed for literal searches, not browsing, stats or reading by id. */
	lower?: string;
	/** Length of the sanitized message before the index cap. */
	length: number;
	truncated: boolean;
	timestamp?: number;
}

export interface HistoryIndex {
	/** User and visible assistant messages in branch order (oldest first). */
	entries: HistoryEntry[];
	byId: Map<string, HistoryEntry>;
	bookmarks: Set<string>;
}

interface BookmarkRecord {
	id: string;
	bookmarked: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

export function visibleMessage(message: unknown) {
	const visible = visibleText(message);
	if (!visible) return;
	const text = sanitize(visible.text);
	return text ? { role: visible.role, text } : undefined;
}

function timestampOf(entry: SessionEntry): number | undefined {
	const time = Date.parse(entry.timestamp);
	return Number.isFinite(time) ? time : undefined;
}

function bookmarkRecord(entry: SessionEntry): BookmarkRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== BOOKMARK_ENTRY) return undefined;
	const data = entry.data;
	if (!isRecord(data) || typeof data.id !== "string" || typeof data.bookmarked !== "boolean") return undefined;
	return { id: data.id, bookmarked: data.bookmarked };
}

/** Build one branch-local snapshot. getBranch() already includes original
 * pre-compaction messages; summaries and non-message entries are skipped. */
export function indexBranch(branch: readonly SessionEntry[], onlyId?: string): HistoryIndex {
	const entries: HistoryEntry[] = [];
	const byId = new Map<string, HistoryEntry>();
	const saved = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "message") {
			// A point read still validates active-branch membership and bookmarks,
			// but need not sanitize or copy any other message.
			if (onlyId !== undefined && entry.id !== onlyId) continue;
			const visible = visibleMessage(entry.message);
			if (!visible) continue;
			const { text, truncated } = clipText(visible.text, MAX_ENTRY_CHARS);
			const item: HistoryEntry = {
				id: entry.id,
				role: visible.role,
				text,
				length: visible.text.length,
				truncated,
				timestamp: timestampOf(entry),
			};
			entries.push(item);
			byId.set(item.id, item);
			continue;
		}
		const bookmark = bookmarkRecord(entry);
		if (!bookmark) continue;
		if (bookmark.bookmarked) saved.add(bookmark.id);
		else saved.delete(bookmark.id);
	}
	// A custom bookmark can only name an entry on this branch to be useful.
	for (const id of [...saved]) if (!byId.has(id)) saved.delete(id);
	return { entries, byId, bookmarks: saved };
}

export interface QueryOptions {
	query?: string;
	role?: RoleFilter;
	bookmarked?: boolean;
	bookmarks?: ReadonlySet<string>;
}

export function searchableText(entry: HistoryEntry) {
	return entry.lower ??= entry.text.toLowerCase();
}

function matches(entry: HistoryEntry, needle: string, options: QueryOptions, bookmarks: ReadonlySet<string>) {
	if (options.role && options.role !== "all" && entry.role !== options.role) return false;
	if (options.bookmarked && !bookmarks.has(entry.id)) return false;
	return !needle || searchableText(entry).includes(needle);
}

/** Matching entries, newest first. query is a literal substring, not a pattern. */
export function filterHistory(
	index: HistoryIndex,
	options: QueryOptions = {},
	bookmarks: ReadonlySet<string> | undefined = options.bookmarks ?? index.bookmarks,
): HistoryEntry[] {
	const needle = normalizeQuery(options.query ?? "");
	const result: HistoryEntry[] = [];
	for (let i = index.entries.length - 1; i >= 0; i--) {
		const entry = index.entries[i];
		if (matches(entry, needle, options, bookmarks)) result.push(entry);
	}
	return result;
}

export interface SearchOptions extends QueryOptions {
	offset?: number;
	limit?: number;
}

/** Start a small context_read near this hit rather than paging from zero.
 * Lowercasing may expand Unicode (e.g. İ), so translate back to source offsets. */
export function readOffset(entry: HistoryEntry, query: string): number {
	const haystack = searchableText(entry);
	const target = haystack.indexOf(normalizeQuery(query));
	if (target <= 120) return 0;
	if (haystack.length === entry.text.length) return target - 120;
	let original = 0, folded = 0;
	for (const point of entry.text) {
		if (folded >= target) break;
		original += point.length;
		folded += point.toLowerCase().length;
	}
	return Math.max(0, original - 120);
}

export function searchHistory(index: HistoryIndex, options: SearchOptions = {}): { total: number; entries: HistoryEntry[] } {
	const all = filterHistory(index, options);
	const offset = Math.max(0, Math.trunc(options.offset ?? 0));
	const limit = options.limit === undefined ? all.length : Math.max(0, Math.trunc(options.limit));
	return { total: all.length, entries: all.slice(offset, offset + limit) };
}

export interface HistoryCounts {
	all: number;
	user: number;
	assistant: number;
	bookmarked: number;
}

export function countHistory(
	index: HistoryIndex,
	query = "",
	bookmarks: ReadonlySet<string> = index.bookmarks,
): HistoryCounts {
	const needle = normalizeQuery(query);
	const counts: HistoryCounts = { all: 0, user: 0, assistant: 0, bookmarked: 0 };
	for (const entry of index.entries) {
		if (needle && !searchableText(entry).includes(needle)) continue;
		counts.all++;
		if (entry.role === "user") counts.user++;
		else counts.assistant++;
		if (bookmarks.has(entry.id)) counts.bookmarked++;
	}
	return counts;
}

function isHighSurrogate(code: number) {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
	return code >= 0xdc00 && code <= 0xdfff;
}

export interface ReadResult {
	id: string;
	role: HistoryRole;
	timestamp?: number;
	offset: number;
	limit: number;
	text: string;
	chars: number;
	indexedChars: number;
	truncated: boolean;
	hasMore: boolean;
	bookmarked: boolean;
}

/** Bounded read of one indexed message. Offsets are UTF-16 code units so
 * callers can page by adding the returned text length. */
export function readHistoryEntry(
	index: HistoryIndex,
	id: string,
	options: { offset?: number; limit?: number; bookmarks?: ReadonlySet<string> } = {},
): ReadResult | undefined {
	const entry = index.byId.get(id);
	if (!entry) return undefined;
	const limit = Math.max(1, Math.min(12_000, Math.trunc(options.limit ?? 4_000)));
	let start = Math.max(0, Math.trunc(options.offset ?? 0));
	if (start > entry.text.length) start = entry.text.length;
	if (start > 0 && start < entry.text.length && isLowSurrogate(entry.text.charCodeAt(start))) start--;
	let end = Math.min(entry.text.length, start + limit);
	// Include a surrogate pair that straddles the limit instead of stalling.
	if (end > start && end < entry.text.length && isHighSurrogate(entry.text.charCodeAt(end - 1))) end++;
	const bookmarks = options.bookmarks ?? index.bookmarks;
	return {
		id: entry.id,
		role: entry.role,
		...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
		offset: start,
		limit,
		text: entry.text.slice(start, end),
		chars: entry.length,
		indexedChars: entry.text.length,
		truncated: entry.truncated,
		hasMore: end < entry.text.length,
		bookmarked: bookmarks.has(entry.id),
	};
}

export function roleLabel(role: HistoryRole): string {
	return role === "user" ? "User" : "Assistant";
}

/** Markdown blockquote for inserting into the main draft. Never sends it. */
export function quoteEntry(entry: HistoryEntry): string {
	const time = formatTime(entry.timestamp);
	const header = `> **${roleLabel(entry.role)}**${time ? ` · ${time}` : ""}${entry.truncated ? " · truncated" : ""}`;
	const body = entry.text
		.split("\n")
		.map(line => (line ? `> ${line}` : ">"))
		.join("\n");
	return `${header}\n${body}`;
}

/** Append a quote to an existing draft with the same spacing as /btw. */
export function appendQuote(draft: string, entry: HistoryEntry): string {
	const quote = quoteEntry(entry);
	return draft ? `${draft}\n\n${quote}` : quote;
}
