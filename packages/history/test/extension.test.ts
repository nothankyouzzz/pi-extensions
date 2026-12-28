import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type RegisteredCommand,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import history from "../src/index.ts";
import { BOOKMARK_ENTRY, indexBranch } from "../src/history.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function seed(session: SessionManager) {
	const user = session.appendMessage({ role: "user", content: "First question about alpha", timestamp: 1 });
	const answer = session.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "hidden reasoning secret", signature: "sig" },
			{ type: "text", text: "Visible answer ALPHA one" },
			{ type: "toolCall", id: "call", name: "bash", arguments: { command: "cat /secret" } },
		],
		api: "fixture", provider: "local", model: "fixture", stopReason: "stop", usage, timestamp: 2,
	} as never);
	session.appendMessage({
		role: "toolResult", toolCallId: "call", toolName: "bash",
		content: [{ type: "text", text: "tool result secret" }], isError: false, timestamp: 3,
	});
	const cjk = session.appendMessage({
		role: "user",
		content: [{ type: "text", text: "CJK 秘密 question with literal a+b.*" }],
		timestamp: 4,
	});
	session.appendCompaction("OPAQUE SUMMARY secret", cjk, 100);
	const after = session.appendMessage({
		role: "assistant", content: [{ type: "text", text: "After compaction alpha finish" }],
		api: "fixture", provider: "local", model: "fixture", stopReason: "stop", usage, timestamp: 5,
	} as never);
	return { user, answer, cjk, after };
}

function harness(t: TestContext, options: { worker?: boolean; mode?: "tui" | "rpc" | "print" | "json" } = {}) {

	const session = SessionManager.inMemory("/tmp");
	const ids = seed(session);
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => void)[]>();
	const tools = new Map<string, ToolDefinition>();
	let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
	let overlay: {
		focused?: boolean;
		render(width: number): string[];
		handleInput?(data: string): void;
		handleMouse?(event: unknown): unknown;
	} | undefined;
	let overlayOptions: unknown;
	let overlayClosed = 0;
	const notices: { text: string; level: string }[] = [];
	const drafts: string[] = [];
	let draft = "";
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			if (name === "history") command = options;
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		appendEntry(customType: string, data?: unknown) {
			session.appendCustomEntry(customType, data);
		},
	} as unknown as ExtensionAPI;
	const env = process.env;
	try {
		process.env = { ...env, PI_AGENT_ROLE: options.worker ? "worker" : "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "" };
		history(pi);
	} finally { process.env = env; }
	const mode = options.mode ?? "tui";
	const ui = {
		notify(text: string, level = "info") { notices.push({ text, level }); },
		custom(factory: (...args: unknown[]) => unknown, customOptions: unknown) {
			overlayOptions = customOptions;
			return new Promise(resolve => {
				overlay = factory(
					{ terminal: { rows: 24 }, requestRender() {} },
					theme,
					keys,
					(value: unknown) => { overlayClosed++; resolve(value); },
				) as typeof overlay;
			});
		},
		getEditorText: () => draft,
		setEditorText: (text: string) => { drafts.push(text); draft = text; },
	};
	const ctx = {
		mode, hasUI: mode === "tui" || mode === "rpc", sessionManager: session, ui,
	} as unknown as ExtensionCommandContext;
	const emit = (event: string, payload: unknown = {}) => {
		for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
	};
	const key = (data: string) => overlay!.handleInput!(data);
	const draw = (width = 90) => overlay!.render(width).map(stripTerminalSequences).join("\n");
	const run = (args = "") => {
		assert.ok(command, "command should be registered");
		return command.handler(args, ctx);
	};
	const callTool = async (name: string, args: unknown) => {
		const tool = tools.get(name);
		assert.ok(tool, `${name} should be registered`);
		const result = await tool.execute("call-1", args as never, undefined, undefined, ctx as never);
		const part = result.content[0];
		assert.equal(part?.type, "text");
		return { json: JSON.parse(part.text), isError: result.isError === true, raw: part.text };
	};
	return {
		session, ids, handlers, tools, notices, drafts, ctx, emit, key, draw, run, callTool,
		command: () => command,
		overlay: () => overlay,
		overlayOptions: () => overlayOptions,
		overlayClosed: () => overlayClosed,
		setDraft: (value: string) => { draft = value; },
	};
}

test("host registers /history and context tools; worker registers no commands or tools", (t) => {
	const host = harness(t);
	assert.equal(host.command()?.description?.includes("/history"), true);
	assert.deepEqual([...host.tools.keys()].sort(), ["context_read", "context_search", "context_stats"]);
	const worker = harness(t, { worker: true });
	assert.equal(worker.command(), undefined);
	assert.equal(worker.tools.size, 0);
	assert.equal(worker.handlers.size, 0);
});

test("search pages and source offsets locate long visible text without replaying unrelated messages", async t => {
	const h = harness(t);
	const first = await h.callTool("context_search", { query: "alpha", limit: 1 });
	const second = await h.callTool("context_search", { query: "alpha", offset: first.json.nextOffset });
	assert.deepEqual(second.json.hits.map((hit: { id: string }) => hit.id), [h.ids.answer, h.ids.user]);
	assert.equal((await h.callTool("context_search", { query: "alpha", bookmarked: true })).json.total, 0);
	const id = h.session.appendMessage({ role: "user", content: "İ".repeat(5000) + "NEEDLE!" + "猫".repeat(5000), timestamp: 7 });
	const hit = (await h.callTool("context_search", { query: "needle" })).json.hits[0];
	assert.equal(hit.id, id);
	const read = await h.callTool("context_read", { id, offset: hit.readOffset, limit: 150 });
	assert.match(read.json.text, /NEEDLE!/);
	assert.equal(read.json.text.length, 150);
	h.session.branch(h.ids.user);
	assert.equal((await h.callTool("context_read", { id })).isError, true);
});

test("agent tools search, read and count only visible branch text, with fresh branch state", async (t) => {
	const h = harness(t);
	const search = await h.callTool("context_search", { query: "alpha" });
	assert.equal(search.isError, false);
	assert.equal(search.json.total, 3);
	assert.deepEqual(search.json.hits.map((hit: { id: string }) => hit.id), [h.ids.after, h.ids.answer, h.ids.user]);
	assert.equal(search.json.hits[0].snippet.includes("After compaction alpha finish"), true);
	assert.equal(search.raw.includes("hidden reasoning"), false);
	assert.equal(search.raw.includes("/secret"), false);
	assert.equal(search.json.hits.some((hit: { id: string }) => hit.id === h.ids.cjk), false);

	const literal = await h.callTool("context_search", { query: "a+b.*" });
	assert.deepEqual(literal.json.hits.map((hit: { id: string }) => hit.id), [h.ids.cjk]);
	const assistant = await h.callTool("context_search", { query: "alpha", role: "assistant", limit: 1 });
	assert.equal(assistant.json.total, 2);
	assert.deepEqual(assistant.json.hits.map((hit: { id: string }) => hit.id), [h.ids.after]);
	assert.match(assistant.json.hint, /context_read/);
	const blank = await h.callTool("context_search", { query: "   " });
	assert.equal(blank.isError, true);

	const read = await h.callTool("context_read", { id: h.ids.answer, limit: 7 });
	assert.equal(read.isError, false);
	assert.equal(read.json.text, "Visible");
	assert.equal(read.json.hasMore, true);
	const rest = await h.callTool("context_read", { id: h.ids.answer, offset: 7, limit: 1000 });
	assert.equal(rest.json.text.startsWith(" answer ALPHA one"), true);
	assert.equal(rest.json.hasMore, false);
	const missing = await h.callTool("context_read", { id: "not-on-branch" });
	assert.equal(missing.isError, true);

	const stats = await h.callTool("context_stats", {});
	assert.equal(stats.json.messages, 4);
	assert.equal(stats.json.user, 2);
	assert.equal(stats.json.assistant, 2);
	assert.equal(stats.json.bookmarked, 0);

	// Fresh branch state: a new message appears without any cached index.
	h.session.appendMessage({ role: "user", content: "brand new branch text", timestamp: 6 });
	assert.equal((await h.callTool("context_search", { query: "brand new" })).json.total, 1);
	// Switching the leaf away removes the abandoned branch from every tool.
	h.session.branch(h.ids.answer);
	assert.equal((await h.callTool("context_search", { query: "After compaction" })).json.total, 0);
	assert.equal((await h.callTool("context_search", { query: "brand new" })).json.total, 0);
	assert.equal((await h.callTool("context_read", { id: h.ids.after })).isError, true);
	h.session.appendMessage({ role: "user", content: "current branch only", timestamp: 7 });
	assert.deepEqual((await h.callTool("context_search", { query: "current branch" })).json.hits.map((hit: { id: string }) => hit.id), [h.session.getLeafId()]);
});

test("non-TUI /history prints a bounded text report without changing the session", async (t) => {
	const rpc = harness(t, { mode: "rpc" });
	const before = JSON.stringify(rpc.session.getEntries());
	await rpc.run("alpha");
	assert.equal(rpc.notices.length, 1);
	assert.equal(rpc.notices[0].level, "info");
	assert.match(rpc.notices[0].text, /History · 3 matches for "alpha" \(newest first\)/);
	assert.match(rpc.notices[0].text, /\[.*\] Assistant .* — After compaction alpha finish/);
	assert.doesNotMatch(rpc.notices[0].text, /hidden reasoning|\/secret|OPAQUE/);
	assert.equal(JSON.stringify(rpc.session.getEntries()), before);
	await rpc.run("does-not-exist");
	assert.match(rpc.notices[1].text, /0 matches/);
	assert.match(rpc.notices[1].text, /No matching/);

	const print = harness(t, { mode: "print" });
	const written: string[] = [];
	const spy = t.mock.method(process.stdout, "write", (text: string) => { written.push(text); return true; });
	try {
		await print.run("");
	} finally {
		spy.mock.restore();
	}
	assert.equal(written.length, 1);
	assert.match(written[0], /History · 4 messages on the active branch/);
	assert.ok(written[0].endsWith("\n"));
	assert.equal(print.notices.length, 0);
});

test("TUI /history prefills a literal query, searches live, filters and inserts into the existing draft without sending", async (t) => {
	const h = harness(t);
	h.setDraft("pending changes");
	const before = JSON.stringify(h.session.getEntries());
	const opened = h.run("alpha");
	assert.ok(h.overlay());
	assert.equal((h.overlayOptions() as { overlay?: boolean }).overlay, true);
	assert.match(h.draw(), /Search alpha/);
	assert.match(h.draw(), /3 matches/);
	assert.match(h.draw(), /After compaction alpha finish/);
	assert.doesNotMatch(h.draw(), /CJK 秘密/);

	// Clear the prefilled query and search a CJK literal live.
	for (let i = 0; i < 5; i++) h.key("\x7f");
	assert.match(h.draw(), /4 messages|4 matches/);
	for (const ch of "秘密") h.key(ch);
	assert.match(h.draw(), /1 match/);
	assert.match(h.draw(), /CJK 秘密 question/);
	for (let i = 0; i < 2; i++) h.key("\x7f");

	// Filter to visible assistant messages and insert the selected quote.
	h.key("\t");
	h.key("\t");
	assert.match(h.draw(), /History · Assistant · 2 matches/);
	assert.match(h.draw(), /After compaction alpha finish/);
	h.key("\x1b[105;3u");
	await opened;
	assert.equal(h.overlayClosed(), 1);
	assert.equal(h.drafts.length, 1);
	assert.match(h.drafts[0], /^pending changes\n\n> \*\*Assistant\*\* · \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n> After compaction alpha finish$/);
	assert.equal(h.notices.length, 0);
	assert.equal(JSON.stringify(h.session.getEntries()), before);
});

test("closing with Escape changes nothing; bookmarks persist as branch custom entries and do not add to message history", async (t) => {
	const h = harness(t);
	h.setDraft("untouched");
	const opened = h.run();
	assert.match(h.draw(), /4 matches/);
	h.key("\x1b");
	await opened;
	assert.deepEqual(h.drafts, []);
	assert.equal(h.notices.length, 0);

	const openedAgain = h.run("alpha");
	assert.match(h.draw(), /3 matches/);
	h.key("\x1b[98;5u"); // bookmark selected (newest: after compaction)
	h.key("\x1b[98;5u"); // remove it
	h.key("\x1b[98;5u"); // bookmark again
	assert.match(h.draw(), /Bookmarked 1/);
	assert.match(h.draw(), /Bookmarked/);
	h.key("\t");
	h.key("\t");
	h.key("\t");
	assert.match(h.draw(), /History · Bookmarked · 1 match/);
	h.key("\x1b");
	await openedAgain;

	const custom = h.session.getBranch().filter(entry => entry.type === "custom" && entry.customType === BOOKMARK_ENTRY);
	assert.equal(custom.length, 3);
	assert.equal((await h.callTool("context_stats", {})).json.messages, 4);
	assert.equal((await h.callTool("context_stats", {})).json.bookmarked, 1);
	assert.deepEqual([...indexBranch(h.session.getBranch()).bookmarks], [h.ids.after]);

	// A fresh browser sees the saved bookmark on the reopened branch.
	const reopened = h.run();
	assert.match(h.draw(), /Bookmarked 1/);
	h.key("\x1b[98;5u");
	assert.match(h.draw(), /Bookmarked 0/);
	h.key("\x1b");
	await reopened;
	assert.deepEqual([...indexBranch(h.session.getBranch()).bookmarks], []);
});

test("session_tree and session_shutdown close an open browser and clear the active lock", async (t) => {
	const h = harness(t);
	for (const event of ["session_tree", "session_shutdown"]) {
		const opened = h.run("alpha");
		assert.match(h.draw(), /3 matches/);
		h.emit(event);
		await opened;
		assert.equal(h.overlayClosed() >= 1, true);
		// The lock was cleared: the command can open again.
		const next = h.run("alpha");
		await Promise.resolve();
		h.key("\x1b");
		await next;
	}
	const open = h.run("alpha");
	assert.match(h.draw(), /3 matches/);
	await h.run("other");
	assert.match(h.draw(), /3 matches/);
	assert.equal(h.notices.at(-1)?.level, "warning");
	assert.match(h.notices.at(-1)?.text ?? "", /already open/);
	h.emit("session_shutdown");
	await open;
});
