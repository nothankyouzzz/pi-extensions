import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Activity } from "@nothankyouzzz/pi-contracts/activity";
import { openDecisions, recap, recapNotice } from "../src/recap.ts";

test("recap isolates the latest question, counts tool results but never includes their payloads", () => {
	const sm = SessionManager.inMemory();
	const ask = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 0 });
	ask("old");
	sm.appendMessage({ role: "toolResult", toolCallId: "a", toolName: "read", isError: false, content: [], timestamp: 1 });
	ask("current");
	sm.appendMessage({ role: "toolResult", toolCallId: "b", toolName: "edit", isError: true,
		content: [{ type: "text", text: "private" }], timestamp: 2 });
	const data = recap(sm.getBranch());
	assert.equal(data.request?.text, "current");
	assert.equal(data.reply, undefined);
	assert.equal(data.tools, 1);
	assert.equal(data.failures, 1);
	assert.equal(data.edits, 0);
	assert.doesNotMatch(JSON.stringify(data), /private|old/);
});

test("recap counts known successful nested edits even on parent failure, never guesses at missing arguments", () => {
	const sm = SessionManager.inMemory();
	sm.appendMessage({ role: "toolResult", toolCallId: "script", toolName: "codemode", isError: true,
		content: [], timestamp: 1, nestedCalls: { complete: false, calls: [
			{ id: "1", name: "edit", status: "ok", argumentsBytes: 120000 },
			{ id: "2", name: "write", status: "unfinished" },
			{ id: "3", name: "edit", status: "error" },
			{ id: "4", name: "workspace__edit", status: "ok", argumentsBytes: 120000 },
			{ id: "5", name: "workspace__edit", status: "ok", arguments: { dryRun: true } },
		] } });
	const data = recap(sm.getBranch());
	assert.equal(data.edits, 1);
	assert.equal(data.tools, 1);
	assert.equal(data.failures, 1);
	assert.match(recapNotice(data, 0, "idle"), /partial/i);
});

test("open decisions keep only unresolved activity metadata and sanitize labels", () => {
	const items: Activity[] = [
		{ source: "plan", id: "current", label: "\x1b[31mPlan\x1b[0m review\n", state: "waiting", detail: " Approve\tor revise " },
		{ source: "tasks", id: "t1", label: "Task t1", state: "pending", detail: "ready" },
		{ source: "tasks", id: "t2", label: "Task t2", state: "done" },
		{ source: "jobs", id: "j1", label: "Job j1", state: "failed" },
		{ source: "goal", id: "current", label: "Goal", state: "removed" },
		{ source: "ui", id: "prompt", label: "   ", state: "waiting" },
	];
	assert.deepEqual(openDecisions(items), [
		{ source: "plan", id: "current", label: "Plan review", detail: "Approve or revise", state: "waiting" },
		{ source: "tasks", id: "t1", label: "Task t1", detail: "ready", state: "pending" },
	]);
});

test("automatic recap notices contain counts only, never message or prompt contents", () => {
	const sm = SessionManager.inMemory();
	sm.appendMessage({ role: "user", content: "TOP SECRET PROMPT", timestamp: 1 });
	sm.appendMessage({
		role: "assistant", content: [{ type: "text", text: "SECRET REPLY" }],
		api: "fixture", provider: "local", model: "fixture", stopReason: "stop", timestamp: 2,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} as never);
	sm.appendMessage({ role: "toolResult", toolCallId: "a", toolName: "bash", isError: true,
		content: [{ type: "text", text: "SECRET TOOL RESULT" }], timestamp: 3 });
	const data = recap(sm.getBranch());
	const text = recapNotice(data, 2, "idle");
	assert.equal(text, "Recap after idle: last question and reply available · 1 tool result (1 error) · 2 open decisions · /recap");
	assert.doesNotMatch(text, /TOP SECRET|SECRET REPLY|SECRET TOOL|Plan review|Approve/);
	const singular = recapNotice({ request: undefined, reply: undefined, tools: 1, failures: 0, edits: 1 }, 1, "resume");
	assert.equal(singular, "Recap after resume: 1 tool result · 1 successful edit/write · 1 open decision · /recap");
});
