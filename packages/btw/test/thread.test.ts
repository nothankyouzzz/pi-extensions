import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createAssistantMessageEventStream, type Api, type AssistantMessage, type Context, type Model, type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { SessionManager, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { capabilities, prepareSideContext } from "@nothankyouzzz/pi-contracts";
import { createThread, snapshot } from "../src/thread.ts";

const model = { provider: "local", id: "demo", api: "fixture", baseUrl: "https://fixture.invalid", contextWindow: 80_000 } as Model<Api>;
const result: AssistantMessage = {
	role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: 3,
	content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "OK", textSignature: "private" }],
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};

function session() {
	const sessionManager = SessionManager.inMemory();
	const requests: { context: Context; options: SimpleStreamOptions; stream: ReturnType<typeof createAssistantMessageEventStream> }[] = [];
	const modelRegistry = {
		streamSimple(_: unknown, context: Context, options: SimpleStreamOptions) {
			const stream = createAssistantMessageEventStream();
			requests.push({ context, options, stream });
			return stream;
		},
		getRegisteredNativeProvider: () => undefined,
	} as unknown as ModelRegistry;
	return { sessionManager, model, modelRegistry, requests };
}

const signal = () => new AbortController().signal;
const done = (message = result) => ({ type: "done" as const, reason: "stop" as const, message });

test("open once, stream text immediately, and pass only completed exchanges to the next request", async () => {
	const host = session();
	const sm = host.sessionManager;
	sm.appendMessage({ role: "user", content: "parent fact", timestamp: 1 });
	sm.appendMessage(result);
	const thread = createThread(host, false);
	sm.appendMessage({ role: "user", content: "later fact", timestamp: 10 });
	const before = JSON.stringify(sm.getEntries());
	const deltas: string[] = [];
	const first = thread.ask("which fact?", signal(), delta => deltas.push(delta));
	const { context, options, stream } = host.requests[0];
	assert.match(JSON.stringify(context), /parent fact/);
	assert.doesNotMatch(JSON.stringify(context), /later fact|private/);
	assert.equal(context.tools, undefined);
	assert.equal(options.cacheRetention, "none");
	assert.ok(options.sessionId);
	stream.push({ type: "thinking_delta", delta: "private", partial: result, contentIndex: 0 });
	stream.push({ type: "text_delta", delta: "O", partial: result, contentIndex: 1 });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(deltas, ["O"]);
	stream.push(done());
	assert.deepEqual(await first, { text: "OK", limited: false });
	const next = thread.ask("why?", signal(), () => {});
	const second = host.requests[1];
	assert.equal(second.options.sessionId, options.sessionId);
	assert.deepEqual(second.context.messages.map(m => m.role), ["user", "assistant", "user"]);
	assert.equal(JSON.stringify(second.context).match(/parent fact/g)?.length, 1);
	assert.doesNotMatch(JSON.stringify(second.context), /later fact|private/);
	second.stream.push(done());
	await next;
	assert.equal(JSON.stringify(sm.getEntries()), before);
});

test("cancelled and failed requests never become history even if old output arrives late", async () => {
	const host = session();
	const thread = createThread(host, true);
	const controller = new AbortController();
	const first = thread.ask("cancelled", controller.signal, () => assert.fail());
	controller.abort();
	assert.equal(host.requests[0].options.signal?.aborted, true);
	const retry = thread.ask("failed", signal(), () => {});
	host.requests[0].stream.push(done());
	await assert.rejects(first, /abort/i);
	host.requests[1].stream.push({ type: "error", reason: "error", error: { ...result, stopReason: "error", errorMessage: "busy" } });
	await assert.rejects(retry, /busy/);
	for (const [message, pattern] of [
		[{ ...result, content: [] }, /no text/],
		[{ ...result, stopReason: "toolUse" as const }, /disabled/],
	] satisfies [AssistantMessage, RegExp][]) {
		const ask = thread.ask("bad", signal(), () => {});
		host.requests.at(-1)!.stream.push(done(message));
		await assert.rejects(ask, pattern);
	}
	const last = thread.ask("last", signal(), () => {});
	const { stream, context } = host.requests.at(-1)!;
	assert.deepEqual(context.messages.map(m => m.content), ["last"]);
	stream.push(done({ ...result, stopReason: "length", content: [{ type: "text", text: "\x1b[2JFinal" }] }));
	assert.deepEqual(await last, { text: "Final", limited: true });
});

test("fresh mode never consults the session or provider checkpoint and uses an independent ID", async () => {
	const host = session();
	Object.defineProperty(host, "sessionManager", { get() { assert.fail("projected a fresh session"); } });
	for (let i = 0; i < 2; i++) {
		const t = createThread(host, true);
		assert.equal(t.parent, undefined);
		const ask = t.ask("just this", signal(), () => {});
		const { stream, context, options } = host.requests[i];
		assert.deepEqual(context.messages.map(m => m.content), ["just this"]);
		assert.equal(options.onPayload, undefined);
		stream.push(done());
		await ask;
	}
	assert.notEqual(host.requests[0].options.sessionId, host.requests[1].options.sessionId);
});

test("plain compaction follows Pi's projection; clipping keeps the newest complete messages or Unicode tail", () => {
	const { sessionManager: sm, modelRegistry } = session();
	sm.appendMessage({ role: "user", content: "hidden old fact", timestamp: 1 });
	const kept = sm.appendMessage({ role: "user", content: "x".repeat(300), timestamp: 2 });
	sm.appendCompaction("summary", kept, 4000);
	sm.appendMessage({ role: "user", content: "newest 🐈!", timestamp: 3 });
	const view = prepareSideContext(modelRegistry, model, sm.buildSessionProjection());
	const full = snapshot(view, 1000);
	assert.match(full.text, /summary/);
	assert.doesNotMatch(full.text, /hidden old fact/);
	const small = snapshot(view, 32);
	assert.equal(small.clipped, true);
	assert.equal(small.count, 1);
	assert.match(small.text, /newest 🐈!/);
	assert.doesNotMatch(small.text, /xxx/);
	assert.equal(snapshot(view, 2).text.endsWith("\n!"), true);
});

test("missing checkpoint owner blocks dispatch; one provider hook is pinned to every turn", async () => {
	const host = session();
	const sm = host.sessionManager;
	sm.appendMessage({ role: "user", content: "before", timestamp: 1 });
	const id = sm.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	sm.appendCompaction("placeholder", id, 1000, { nativeCompact: { provider: model.provider } }, true);
	assert.throws(() => createThread(host, false), /provider extension/);
	assert.equal(host.requests.length, 0);
	let calls = 0;
	const hook = () => "checkpoint";
	Object.assign(host.modelRegistry, { getRegisteredNativeProvider: () => ({
		[capabilities]: { prepareSideContext() { calls++; return hook; } },
	}) });
	const thread = createThread(host, false);
	for (const q of ["first", "second"]) {
		const ask = thread.ask(q, signal(), () => {});
		const { context, options, stream } = host.requests.at(-1)!;
		assert.equal(options.onPayload, hook);
		assert.match(JSON.stringify(context), /kept/);
		assert.doesNotMatch(JSON.stringify(context), /placeholder|before|checkpoint/);
		stream.push(done());
		await ask;
	}
	assert.equal(calls, 1);
});
