import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	BOOKMARK_ENTRY,
	appendQuote,
	countHistory,
	filterHistory,
	indexBranch,
	quoteEntry,
	readHistoryEntry,
	searchHistory,
	type HistoryEntry,
} from "../src/history.ts";
import { MAX_ENTRY_CHARS, excerpt, sanitize, sanitizeLine } from "../src/text.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function assistant(content: unknown[], timestamp: number) {
	return {
		role: "assistant", content, api: "fixture", provider: "local", model: "fixture",
		stopReason: "stop", usage, timestamp,
	} as never;
}

function fixture() {
	const session = SessionManager.inMemory("/tmp");
	const user1 = session.appendMessage({ role: "user", content: "First question about alpha", timestamp: 1_700_000_000_000 });
	const assistant1 = session.appendMessage(assistant([
		{ type: "thinking", thinking: "hidden reasoning secret", signature: "opaque-signature" },
		{ type: "text", text: "Visible answer ALPHA one" },
		{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "cat /secret" } },
	], 1_700_000_001_000));
	const tool = session.appendMessage({
		role: "toolResult", toolCallId: "call-1", toolName: "bash",
		content: [{ type: "text", text: "tool output secret" }], isError: false, timestamp: 1_700_000_002_000,
	});
	const user2 = session.appendMessage({
		role: "user",
		content: [
			{ type: "image", data: "private-image", mimeType: "image/png" },
			{ type: "text", text: "CJK 秘密 question with literal a+b.*" },
		],
		timestamp: 1_700_000_003_000,
	});
	const assistant2 = session.appendMessage(assistant([
		{ type: "text", text: "Line one\nLine two alpha\n\nLine four" },
	], 1_700_000_004_000));
	const custom = session.appendCustomMessageEntry("ext", "extension hidden message", true);
	const bash = session.appendMessage({
		role: "bashExecution", command: "echo secret", output: "secret output", exitCode: 0,
		cancelled: false, truncated: false, timestamp: 1_700_000_005_000,
	});
	session.appendCustomEntry("other-extension", { hidden: true });
	const firstKept = user2;
	session.appendCompaction("OPAQUE COMPACTION SUMMARY secret", firstKept, 500);
	const assistant3 = session.appendMessage(assistant([
		{ type: "text", text: "After compaction alpha finish" },
	], 1_700_000_006_000));
	return { session, user1, assistant1, tool, user2, assistant2, custom, bash, assistant3 };
}

test("indexes only user and visible assistant text on the branch, including pre-compaction messages", () => {
	const { session, user1, assistant1, tool, user2, assistant2, custom, bash, assistant3 } = fixture();
	const branch = session.getBranch();
	// Compaction is a branch entry, but the original messages before it stay on the branch.
	assert.ok(branch.some(entry => entry.type === "compaction"));
	const index = indexBranch(branch);
	assert.deepEqual(index.entries.map(entry => entry.id), [user1, assistant1, user2, assistant2, assistant3]);
	for (const excluded of [tool, custom, bash]) {
		assert.equal(index.byId.has(excluded), false);
	}
	const allText = index.entries.map(entry => entry.text).join("\n");
	assert.match(allText, /Visible answer ALPHA one/);
	assert.match(allText, /CJK 秘密 question with literal a\+b\.\*/);
	assert.match(allText, /After compaction alpha finish/);
	for (const secret of ["hidden reasoning", "opaque-signature", "tool output", "OPAQUE COMPACTION", "extension hidden", "secret output", "cat /secret", "private-image"]) {
		assert.doesNotMatch(allText, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
	assert.equal(index.entries.find(entry => entry.id === user2)?.role, "user");
	assert.equal(index.entries.find(entry => entry.id === assistant2)?.role, "assistant");
	const stored = branch.find(entry => entry.id === assistant1)!;
	assert.equal(index.entries.find(entry => entry.id === assistant1)?.timestamp, Date.parse(stored.timestamp));
});

test("literal search is case-insensitive, newest first, and respects role and limits", () => {
	const { session, user1, assistant1, user2, assistant2, assistant3 } = fixture();
	const index = indexBranch(session.getBranch());
	const alpha = searchHistory(index, { query: "alpha" });
	assert.deepEqual(alpha.entries.map(entry => entry.id), [assistant3, assistant2, assistant1, user1]);
	assert.equal(alpha.total, 4);
	const upper = searchHistory(index, { query: "AlPhA" });
	assert.deepEqual(upper.entries.map(entry => entry.id), alpha.entries.map(entry => entry.id));
	const literal = searchHistory(index, { query: "a+b.*" });
	assert.deepEqual(literal.entries.map(entry => entry.id), [user2]);
	assert.equal(searchHistory(index, { query: "a.*b" }).total, 0);
	assert.deepEqual(searchHistory(index, { query: "秘密" }).entries.map(entry => entry.id), [user2]);
	const assistantOnly = searchHistory(index, { query: "alpha", role: "assistant" });
	assert.deepEqual(assistantOnly.entries.map(entry => entry.id), [assistant3, assistant2, assistant1]);
	const page = searchHistory(index, { query: "alpha", limit: 2, offset: 1 });
	assert.equal(page.total, 4);
	assert.deepEqual(page.entries.map(entry => entry.id), [assistant2, assistant1]);
	assert.equal(filterHistory(index, { query: "  alpha  " }).length, 4);
	assert.equal(filterHistory(index, { query: "" }).length, 5);
	const counts = countHistory(index, "alpha");
	assert.deepEqual(counts, { all: 4, user: 1, assistant: 3, bookmarked: 0 });
});

test("bookmarks come from branch custom entries, newest state wins, and off-branch ids are ignored", () => {
	const { session, user1, assistant1, user2, assistant2, assistant3 } = fixture();
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: assistant1, bookmarked: true });
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: assistant2, bookmarked: true });
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: assistant1, bookmarked: false });
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: "missing-entry", bookmarked: true });
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: 7, bookmarked: true });
	session.appendCustomEntry(BOOKMARK_ENTRY, "broken");
	let index = indexBranch(session.getBranch());
	assert.deepEqual([...index.bookmarks], [assistant2]);
	assert.deepEqual(searchHistory(index, { query: "alpha" }).entries.map(entry => entry.id), [assistant3, assistant2, assistant1, user1]);
	const marked = searchHistory(index, { query: "alpha", bookmarked: true });
	assert.deepEqual(marked.entries.map(entry => entry.id), [assistant2]);
	assert.equal(countHistory(index, "alpha").bookmarked, 1);
	session.appendCustomEntry(BOOKMARK_ENTRY, { id: assistant2, bookmarked: false });
	index = indexBranch(session.getBranch());
	assert.deepEqual([...index.bookmarks], []);
	assert.equal(searchHistory(index, { query: "alpha", bookmarked: true }).total, 0);
	assert.equal(searchHistory(index, { query: "alpha", role: "user", bookmarked: true }).total, 0);
});

test("branch switching changes the index and never leaks entries from the abandoned branch", () => {
	const session = SessionManager.inMemory("/tmp");
	const root = session.appendMessage({ role: "user", content: "shared root", timestamp: 1000 });
	const oldLeaf = session.appendMessage({ role: "assistant", content: [{ type: "text", text: "abandoned branch answer" }], timestamp: 2000 } as never);
	session.appendMessage({ role: "user", content: "abandoned follow-up", timestamp: 3000 });
	session.branch(root);
	session.appendMessage({ role: "assistant", content: [{ type: "text", text: "current branch answer" }], timestamp: 4000 } as never);
	session.appendMessage({ role: "user", content: "current follow-up", timestamp: 5000 });
	const index = indexBranch(session.getBranch());
	assert.deepEqual(index.entries.map(entry => entry.text), ["shared root", "current branch answer", "current follow-up"]);
	assert.equal(index.byId.has(oldLeaf), false);
	assert.equal(searchHistory(index, { query: "abandoned" }).total, 0);
	assert.equal(searchHistory(index, { query: "current" }).total, 2);
});

test("reading pages sanitized text by stable id without splitting surrogate pairs", () => {
	const session = SessionManager.inMemory("/tmp");
	const emoji = session.appendMessage({ role: "user", content: "😀😀 tail", timestamp: 1000 });
	const index = indexBranch(session.getBranch());
	const first = readHistoryEntry(index, emoji, { limit: 1 });
	assert.deepEqual(first && { text: first.text, offset: first.offset, hasMore: first.hasMore }, { text: "😀", offset: 0, hasMore: true });
	const second = readHistoryEntry(index, emoji, { offset: first!.text.length, limit: 1 });
	assert.deepEqual(second && { text: second.text, offset: second.offset, hasMore: second.hasMore }, { text: "😀", offset: 2, hasMore: true });
	const rest = readHistoryEntry(index, emoji, { offset: 2, limit: 100 });
	assert.equal(rest?.text, "😀 tail");
	assert.equal(rest?.hasMore, false);
	assert.equal(readHistoryEntry(index, "missing"), undefined);

	const { session: full, assistant1 } = fixture();
	full.appendCustomEntry(BOOKMARK_ENTRY, { id: assistant1, bookmarked: true });
	const fullIndex = indexBranch(full.getBranch());
	const head = readHistoryEntry(fullIndex, assistant1, { limit: 7 });
	assert.equal(head?.text, "Visible");
	assert.equal(head?.hasMore, true);
	assert.equal(head?.bookmarked, true);
	assert.equal(head?.role, "assistant");
	const next = readHistoryEntry(fullIndex, assistant1, { offset: head!.offset + head!.text.length, limit: 100 });
	assert.equal(next?.text.startsWith(" answer"), true);
	assert.equal(readHistoryEntry(fullIndex, assistant1, { offset: 99999 })?.text, "");
});

test("large messages are capped in the index and flagged as truncated", () => {
	const session = SessionManager.inMemory("/tmp");
	const text = "x".repeat(MAX_ENTRY_CHARS) + " beyond the cap";
	const id = session.appendMessage({ role: "user", content: text, timestamp: 1000 });
	const index = indexBranch(session.getBranch());
	const entry = index.byId.get(id)!;
	assert.equal(entry.text.length, MAX_ENTRY_CHARS);
	assert.equal(entry.length, text.length);
	assert.equal(entry.truncated, true);
	assert.equal(searchHistory(index, { query: "beyond the cap" }).total, 0);
	const read = readHistoryEntry(index, id, { offset: MAX_ENTRY_CHARS - 10, limit: 100 });
	assert.equal(read?.truncated, true);
	assert.equal(read?.hasMore, false);
});

test("quotes are Markdown blockquotes and append to an existing draft without replacing it", () => {
	const { session, assistant2 } = fixture();
	const index = indexBranch(session.getBranch());
	const entry = index.byId.get(assistant2)!;
	const quote = quoteEntry(entry);
	assert.match(quote, /^> \*\*Assistant\*\* · \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n> Line one\n> Line two alpha\n>\n> Line four$/);
	assert.equal(appendQuote("existing draft", entry), "existing draft\n\n" + quote);
	assert.equal(appendQuote("", entry), quote);
	const truncated: HistoryEntry = { ...entry, truncated: true };
	assert.match(quoteEntry(truncated), /truncated/);
});

test("sanitization strips terminal controls, bidi overrides and formatting noise while keeping newlines", () => {
	assert.equal(sanitize("  \x1b[31mred\x1b[0m\nline\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\n\x07\x00\tend  "), "red\nlinelink\n  end");
	assert.equal(sanitize("a\u202eb"), "ab");
	assert.equal(sanitizeLine("one\ntwo\x1b[2Jthree"), "one twothree");
	assert.equal(sanitizeLine("  keep spaces  "), "  keep spaces  ");
	const text = "a much longer prefix target suffix here";
	const out = excerpt(text, "target", 20);
	assert.ok(out.startsWith("…"));
	assert.ok(out.endsWith("…"));
	assert.ok(out.includes("target"));
	assert.ok(out.length <= 22);
});
