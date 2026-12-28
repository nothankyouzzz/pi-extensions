import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { inspect } from "../src/inspect.ts";
import { summary } from "../src/report.ts";
import { fixture, tool } from "./fixture.ts";

const usage: Usage = {
	input: 42_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 42_100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const user = (content: string) => ({ role: "user" as const, timestamp: 0, content });

test("only edited model-visible messages on the active path contribute", t => {
	const { pi, ctx, session } = fixture(t);
	const root = session.appendMessage(user("large".repeat(800)));
	session.appendMessage(user("abandoned".repeat(200)));
	session.branch(root);
	const keep = session.appendMessage(user("first"));
	const omit = session.appendMessage(user("discard"));
	session.appendContextEdit(root, { content: "a" });
	session.appendContextEdit(keep, { content: "new text!" });
	session.appendContextEdit(omit, null);
	session.appendCustomEntry("ignored", { payload: "ignored".repeat(50) });
	session.appendUsage("worker", "fixture", "local/test", usage);
	session.appendMessage({
		role: "bashExecution", command: "echo", output: "ignored", cancelled: false,
		timestamp: 1, truncated: false, exitCode: 0, excludeFromContext: true,
	});
	session.appendCustomMessageEntry("private label", "1234", false, { data: "ignored" });
	const s = inspect(pi, ctx);
	assert.deepEqual(s.messages.total, { tokens: 5, count: 3 });
	assert.equal(s.estimate, 6);
	assert.equal(s.gap, 49_994);
	assert.match(summary(s), /Unattributed: 49,994/);
	assert.equal(s.heaviest[0].label, "#2 User");
	session.branch(root);
	assert.equal(inspect(pi, ctx).messages.total.tokens, 1_000);
});

test("compaction keeps just the checkpoint's current prompt once, summary and edited suffix; no stale usage", t => {
	const { pi, ctx, session } = fixture(t);
	session.appendMessage({ role: "system", timestamp: 1, content: "old prompt".repeat(500) });
	session.appendMessage(user("forgotten".repeat(300)));
	const keep = session.appendMessage(user("retained".repeat(100)));
	session.appendMessage({
		role: "assistant", timestamp: 2, content: [{ type: "text", text: "kept" }],
		api: "anthropic-messages", model: "local/test", provider: "fixture", usage, stopReason: "stop",
	});
	session.appendCompaction("short", keep, 180_000);
	session.appendContextEdit(keep, { content: "part" });
	session.appendMessage({ role: "system", content: "", sections: { patch: "later".repeat(100) }, timestamp: 3 });
	ctx.getContextUsage = () => ({ tokens: null, percent: null, contextWindow: 200_000 });
	const s = inspect(pi, ctx);
	assert.equal(s.messages.total.count, 3);
	assert.equal(s.messages.roles.find(row => row.label === "User")?.tokens, 1);
	assert.ok(s.messages.roles.find(row => row.label === "Compaction summary"));
	assert.equal(s.system, 1);
	assert.ok(s.estimate > 3 && s.estimate < 100);
	assert.equal(s.usage.used, null);
	assert.equal(s.usage.free, null);
	assert.equal(s.gap, null);
	assert.match(summary(s), /Remaining: unknown/);
	assert.doesNotMatch(summary(s), /42,100|180,000|\d+%/);
	session.appendCompaction("shorter", null, 50);
	assert.equal(inspect(pi, ctx).messages.total.count, 1);
});

test("the model's exact override wins; invalid settings are not silently replaced by defaults", t => {
	const { pi, ctx } = fixture(t);
	assert.equal(inspect(pi, ctx).usage.threshold, 183_616);
	pi.getSettings = () => ({ compaction: {
		reserveTokens: 1_500, modelOverrides: { "fixture/local/test": { reserveTokens: 150_000 } },
	} });
	const s = inspect(pi, ctx);
	assert.equal(s.usage.threshold, 50_000);
	assert.equal(s.usage.free, 150_000);
	assert.match(summary(s), /Until threshold: 0\b/);
	ctx.model = { provider: "fixture", id: "local/Test", contextWindow: 200_000 };
	assert.equal(inspect(pi, ctx).usage.threshold, 198_500);
	pi.getSettings = () => ({ compaction: { enabled: false } });
	assert.match(summary(inspect(pi, ctx)), /Auto-compaction: off/);
	pi.getSettings = () => ({ compaction: { reserveTokens: -1 } });
	assert.match(summary(inspect(pi, ctx)), /Auto-compaction: unknown/);
});

test("no usage never means zero, while a known zero, overflow and overestimates stay visible", t => {
	const { pi, ctx } = fixture(t);
	ctx.getContextUsage = () => undefined;
	assert.equal(inspect(pi, ctx).usage.limit, 200_000);
	ctx.model = undefined;
	assert.equal(inspect(pi, ctx).usage.limit, null);
	assert.match(summary(inspect(pi, ctx)), /Used: unknown/);
	ctx.getContextUsage = () => ({ tokens: 0, contextWindow: 20_000, percent: 0 });
	assert.match(summary(inspect(pi, ctx)), /Overestimate: 1\b/);
	assert.equal(inspect(pi, ctx).usage.free, 20_000);
	ctx.getContextUsage = () => ({ tokens: 21_000, contextWindow: 20_000, percent: 105 });
	assert.match(summary(inspect(pi, ctx)), /Over window: 1,000/);
});

test("only declared schemas count, once; absent declarations are explicitly unknown", t => {
	const { pi, ctx } = fixture(t);
	const tools = [tool("active"), tool("inactive"), tool("wrapped"), tool("bad")];
	const circular = { self: {} };
	circular.self = circular;
	Object.assign(tools[3].parameters, circular);
	pi.getAllTools = () => tools;
	pi.getActiveTools = () => ["active", "wrapped", "missing", "active", "bad"];
	ctx.getSystemPromptOptions = () => ({ cwd: "fixture", hiddenTools: ["wrapped"] });
	const s = inspect(pi, ctx);
	const { name, description, parameters } = tools[0];
	assert.equal(s.definitions, Math.ceil(JSON.stringify({ name, description, parameters }).length / 4));
	assert.deepEqual(s.tools.map(tool => tool.label), ["active", "missing", "bad"]);
	assert.equal(s.missing, 2);
	assert.equal(s.tools[1].tokens, null);
	assert.match(summary(s), /Partial subtotal/);
});

test("tool results, images, calls and reasoning are included once, not ledger usage, signatures or details", t => {
	const { pi, ctx, session } = fixture(t);
	const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA".repeat(5000) };
	session.appendMessage({ role: "user", timestamp: 1, content: [image] });
	session.appendMessage({
		role: "assistant", timestamp: 2, api: "anthropic-messages", model: "local/test", provider: "fixture", usage,
		stopReason: "toolUse", content: [
			{ type: "thinking", thinking: "12345678" },
			{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "private".repeat(2000) },
			{ type: "toolCall", id: "c1", name: "run", arguments: { note: "go" } },
		],
	});
	session.appendMessage({
		role: "toolResult", timestamp: 3, toolName: "run", toolCallId: "c1", isError: false, usage,
		content: [{ type: "text", text: "data" }, image], details: { body: "private".repeat(3000) },
	});
	const s = inspect(pi, ctx);
	const picture = estimateTokens({ role: "user", timestamp: 1, content: [image] });
	assert.ok(picture > 0);
	assert.deepEqual(s.messages.images, { tokens: 2 * picture, count: 2 });
	assert.deepEqual(s.messages.results, [{ label: "run", tokens: picture + 1, count: 1 }]);
	assert.equal(s.messages.calls.count, 1);
	assert.ok(s.messages.calls.tokens > 0);
	assert.equal(s.messages.redacted, 1);
	assert.equal(s.messages.thinking.tokens, 2);
	assert.equal(s.messages.total.tokens, convertToLlm(session.buildSessionProjection().messages)
		.reduce((n, m) => n + estimateTokens(m), 0));
	assert.equal(s.heaviest[0].label, "#3 Tool result · 1 image · run");
	assert.doesNotMatch(JSON.stringify(s), /private|AAAA/);
	pi.getSettings = () => ({ images: { blockImages: true } });
	assert.equal(inspect(pi, ctx).estimate, s.estimate - picture * 2);
});
