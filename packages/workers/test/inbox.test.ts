import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent, TurnEndEventResult } from "@earendil-works/pi-coding-agent";
import { workerInbox } from "../dist/inbox.js";

function fixture() {
	type Listener = (event: Partial<TurnEndEvent>, context: ExtensionContext) => TurnEndEventResult | undefined;
	const handlers = new Set<Listener>();
	const sent: { content: string; options: unknown }[] = [];
	const ctrl = new AbortController();
	const ctx = { signal: ctrl.signal, isIdle: () => false } as ExtensionContext;
	const pi = {
		on(name: string, fn: Listener) {
			assert.equal(name, "turn_end");
			handlers.add(fn);
			return () => handlers.delete(fn);
		},
		sendMessage({ content }: { content: string }, options: unknown) { sent.push({ content, options }); },
	} as unknown as ExtensionAPI;
	return { inbox: workerInbox(pi, "worker-test"), handlers, sent, ctx, ctrl };
}

test("25 reports during one step join the next request in order, preserving other proposals", () => {
	const { inbox, handlers, sent, ctx } = fixture();
	const messages = Array.from({ length: 25 }, (_, i) => "update " + i);
	for (const text of messages) inbox.send(ctx, text);
	assert.equal(handlers.size, 1);
	assert.deepEqual(sent, []);
	const prior = { type: "custom" as const, customType: "other", data: 5 };
	const result = [...handlers][0]({ outcome: "completed", entries: [prior] }, ctx);
	assert.deepEqual(result, { continue: true, entries: [prior, {
		type: "custom_message", display: true, customType: "worker-test", content: messages.join("\n\n"),
	}] });
	assert.equal(handlers.size, 0);
	inbox.settled(false);
	assert.deepEqual(sent, []);
});

test("one bounded batch preserves order and discloses overflow without queuing another turn", () => {
	const { inbox, handlers, sent, ctx } = fixture();
	for (let i = 0; i < 80; i++) inbox.send(ctx, `report-${i}`);
	inbox.settled(false);
	assert.match(sent[0].content, /report-63\n\n\[16 further/);
	assert.doesNotMatch(sent[0].content, /report-64/);
	for (let i = 0; i < 10; i++) inbox.send(ctx, "📝".repeat(20000));
	inbox.settled(false);
	assert.ok(Buffer.byteLength(sent[1].content) <= 128 * 1024);
	assert.match(sent[1].content, /9 further/);
	assert.equal(handlers.size, 0);
	inbox.send(ctx, "new");
	inbox.settled(false);
	assert.equal(sent[2].content, "new");
});

test("late reports wake once; idle results still reach a waiting coordinator", () => {
	const { inbox, ctx, handlers, sent } = fixture();
	inbox.send(ctx, "one");
	inbox.send(ctx, "two");
	inbox.settled(false);
	inbox.settled(false);
	assert.equal(handlers.size, 0);
	inbox.send({ ...ctx, isIdle: () => true }, "three");
	const options = { triggerTurn: true, deliverAs: "steer" };
	assert.deepEqual(sent, [{ content: "one\n\ntwo", options }, { content: "three", options }]);
});

test("abort, session reset and tool errors never force an extra request", () => {
	const { inbox, ctx, handlers, ctrl, sent } = fixture();
	inbox.send(ctx, "failure");
	assert.equal([...handlers][0]({ outcome: "error", entries: [] }, ctx)?.continue, undefined);
	inbox.send(ctx, "previous session");
	inbox.reset();
	inbox.send(ctx, "cancel");
	inbox.settled(true);
	inbox.send(ctx, "pending");
	ctrl.abort();
	assert.equal([...handlers][0]({ outcome: "completed", entries: [] }, ctx), undefined);
	inbox.send(ctx, "stale");
	assert.equal(handlers.size, 0);
	inbox.settled(false);
	assert.deepEqual(sent, []);
});
