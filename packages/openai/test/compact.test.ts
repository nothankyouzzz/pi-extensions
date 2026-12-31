import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import test, { type TestContext } from "node:test";
import {
	convertToLlm, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { prepareSideContext, providerCapabilities } from "@nothankyouzzz/pi-contracts";
import extension from "../src/index.ts";
import { replay, type NativeState } from "../src/compact/codex.ts";

// Exercise Pi's actual session projection, provider serialization, SSE parser,
// compaction and extension dispatch. No real credentials, files or API calls.
async function fixture(t: TestContext, { keepRecentTokens = 5, targetKeep = 20000, auto = false, fast = false, ws = false, worker = false, workerSpeed = "" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-native-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
		PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "", PI_AGENT_ROLE: worker ? "worker" : "",
		PI_TEAM_ID: worker ? "test-worker" : "", PI_WORKER_SPEED: workerSpeed,
	});
	const calls: { url: string; input: Record<string, unknown>[]; tier?: string; originator: string | null }[] = [];
	const statuses = new Map<string, string | undefined>();
	if (fast) writeFileSync(join(dir, "speed.json"), JSON.stringify({ "openai-codex/gpt-6.3-astra": "fast" }));
	const notices: string[] = [];
	const control = {
		enabled: true, confirm: true, count: 1, complete: true, prompts: 0,
		onConfirm: undefined as (() => Promise<void>) | undefined,
	};
	t.mock.method(globalThis, "fetch", async (url: string | Request, init?: RequestInit) => {
		const request = new Request(url, init);
		const bytes = Buffer.from(await request.arrayBuffer());
		const plain = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
		const { input, service_tier } = JSON.parse(plain.toString()) as { input: Record<string, unknown>[]; service_tier?: string };
		calls.push({ url: request.url, input, tier: service_tier, originator: request.headers.get("originator") });
		const compacting = input.at(-1)?.type === "compaction_trigger";
		const id = `r${calls.length}`;
		const output = compacting ? Array.from({ length: control.count }, () => ({
			type: "compaction", encrypted_content: `checkpoint-${id}`,
		})) : [{ type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text: `answer-${id}` }] }];
		const events = [
			{ type: "response.created", response: { id } },
			...output.flatMap((item, output_index) => ["added", "done"].map(phase => ({ type: `response.output_item.${phase}`, output_index, item }))),
			...(control.complete ? [{ type: "response.completed", response: { id, status: "completed", output } }] : []),
		];
		return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: {
			"content-type": "text/event-stream", "x-codex-primary-used-percent": "18", "x-codex-primary-window-minutes": "300",
		} });
	});
	const fixturePayload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "local-test" } })).toString("base64");
	const authPath = join(dir, "auth.json");
	writeFileSync(authPath, JSON.stringify({ "openai-codex": {
		type: "oauth", access: `fixture.${fixturePayload}.local`, refresh: "local", expires: Date.now() + 3600000,
	} }), { mode: 0o600 });
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(dir, "cache.json") });
	t.after(() => runtime.dispose());
	await runtime.setRuntimeApiKey("openai", "local-test");
	const owner = runtime.getModel("openai-codex", workerSpeed === "ultrafast" ? "gpt-6.2-sol" : "gpt-6.3-astra")!;
	const other = runtime.getModel("openai", "gpt-6.3-astra")!;
	assert.ok(owner && other);
	const settingsManager = SettingsManager.inMemory({
		transport: ws ? "websocket-cached" : "sse", retry: { enabled: false },
		compaction: {
			enabled: auto, keepRecentTokens: targetKeep,
			modelOverrides: { "openai-codex/gpt-6.3-astra": { keepRecentTokens, reserveTokens: auto ? owner.contextWindow - 50 : 16384 } },
		},
	});
	const open = async (manager: SessionManager) => {
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true,
			extensionFactories: [pi => { if (control.enabled) extension(pi); }],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: dir, agentDir: dir, model: owner, modelRuntime: runtime, noTools: "all",
			settingsManager, sessionManager: manager, resourceLoader,
		});
		t.after(() => session.dispose());
		await session.bindExtensions({ mode: workerSpeed ? "rpc" : "tui", onError: e => notices.push(e.error), uiContext: {
			setStatus: (key: string, value: string) => statuses.set(key, value),
			confirm: async () => {
				control.prompts++;
				await control.onConfirm?.();
				return control.confirm;
			},
			notify: (s: string) => notices.push(s), getEditorText: () => "", setEditorText: () => {},
		} as unknown as ExtensionUIContext });
		return session;
	};
	const manager = SessionManager.inMemory(dir);
	manager.appendMessage({ role: "user", content: "old history to compress", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "recent message retained outside checkpoint", timestamp: 2 });
	const session = await open(manager);
	return { calls, control, owner, other, session, notices, settingsManager, open, manager, statuses, runtime };
}

test("real provider dispatch keeps Pi identity, applies speed only to foreground turns and isolates usage", async t => {
	const { session, calls, statuses, other, owner, runtime } = await fixture(t, { fast: true });
	assert.equal(session.extensionRunner.hasHandlers("turn_end"), false);
	await session.prompt("foreground");
	assert.equal(calls[0].originator, "pi");
	const caps = providerCapabilities(runtime, owner.provider)!;
	assert.equal(caps.getSpeed?.(owner)?.selected, "fast");
	assert.equal(statuses.get("provider.speed:openai-codex"), "fast");
	assert.equal(caps.getUsage?.(owner)?.[0].windows[0].left, 82);
	assert.equal(caps.getUsage?.(other), undefined);
	assert.equal(caps.getUsage?.({ ...owner, baseUrl: "https://proxy.invalid" }), undefined);
	assert.equal(calls[0].tier, "priority");
	assert.equal(statuses.get("provider.usage:openai-codex"), "5h 82%");
	await session.compact();
	assert.equal(calls[1].tier, undefined);
	await session.setModel(other);
	assert.equal(statuses.get("provider.speed:openai-codex"), undefined);
	assert.equal(caps.getSpeed?.(owner), undefined);
	assert.equal(statuses.get("provider.usage:openai-codex"), undefined);
	await session.prompt("on API");
	assert.equal(calls.at(-1)?.originator, null);
	assert.equal(calls.at(-1)?.tier, undefined);
	assert.equal(statuses.get("provider.usage:openai-codex"), undefined);
});

test("Pi reuses a WebSocket and forwards Codex quota events without replaying the full history", async t => {
	const requests: { previous_response_id?: string; service_tier?: string; input: unknown[] }[] = [];
	const origins: string[] = [];
	class FixtureSocket extends EventTarget {
		readyState = 1;
		constructor(_url: string, options: { headers: Record<string, string> }) {
			super();
			origins.push(options.headers.originator);
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		close() { this.readyState = 3; }
		send(body: string) {
			requests.push(JSON.parse(body));
			const id = "r" + requests.length;
			const item = { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: "ok" }] };
			const events = [
				{ type: "response.created", response: { id } },
				{ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 36, window_minutes: 10080 } } },
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { id, status: "completed", service_tier: "priority", output: [item] } },
			];
			setImmediate(() => {
				for (const event of events) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
			});
		}
	}
	const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FixtureSocket });
	t.after(() => { Object.defineProperty(globalThis, "WebSocket", original); });
	const { session, calls, statuses } = await fixture(t, { fast: true, ws: true });
	await session.prompt("first turn");
	await session.prompt("next turn");
	assert.equal(calls.length, 0);
	assert.deepEqual(origins, ["pi"]);
	assert.equal(requests[0].service_tier, "priority");
	assert.equal(requests[1].previous_response_id, "r1");
	assert.doesNotMatch(JSON.stringify(requests[1].input), /first turn/);
	assert.equal(statuses.get("provider.usage:openai-codex"), "7d 64%");
});

test("reload without the package removes only its own registrations and refuses orphaned side contexts", async t => {
	const { session, calls, runtime, control, owner, other, manager } = await fixture(t);
	await session.compact();
	const first = runtime.getRegisteredNativeProvider(owner.provider);
	const replacement = { ...runtime.getRegisteredNativeProvider(other.provider)!, name: "replacement" };
	runtime.registerNativeProvider(replacement);
	control.enabled = false;
	await session.reload();
	assert.ok(!runtime.getRegisteredNativeProvider(owner.provider), "stale provider after reload");
	assert.equal(runtime.getRegisteredNativeProvider(other.provider), replacement);
	const bind = () => prepareSideContext(runtime, owner, manager.buildSessionProjection());
	assert.throws(bind, /original provider/);
	control.enabled = true;
	await session.reload();
	assert.notEqual(runtime.getRegisteredNativeProvider(owner.provider), first);
	assert.ok(bind().onPayload);
	assert.equal(calls.length, 1);
});

test("a worker never inherits UI speed, quota output or new native compactions", async t => {
	const { session, calls, statuses } = await fixture(t, { worker: true, fast: true });
	await session.prompt("worker");
	await session.compact();
	assert.equal(calls.length, 2);
	assert.ok(calls.every(request => !request.tier && !request.input.some(item => item.type === "compaction_trigger")));
	assert.equal(statuses.get("provider.speed:openai-codex"), undefined);
	assert.equal(statuses.get("provider.usage:openai-codex"), undefined);
});

test("explicit RPC worker speed uses Codex priority on foreground turns only", async t => {
	const { session, calls, runtime, owner, statuses } = await fixture(t, { worker: true, workerSpeed: "fast" });
	const speed = providerCapabilities(runtime, owner.provider)?.getSpeed?.(owner);
	assert.equal(speed?.selected, "fast");
	assert.ok(speed?.available.includes("fast"));
	await session.prompt("foreground");
	await session.compact();
	await runtime.complete(owner, { messages: [{ role: "user", content: "side question", timestamp: 5 }] }, { sessionId: "side", transport: "sse" });
	assert.deepEqual(calls.map(c => c.tier), ["priority", undefined, undefined]);
	assert.equal(statuses.get("provider.speed:openai-codex"), undefined);
});

test("a supported RPC worker requests ultrafast on follow-ups too", async t => {
	const { session, calls } = await fixture(t, { worker: true, workerSpeed: "ultrafast" });
	await session.prompt("check speed");
	await session.prompt("again");
	assert.deepEqual(calls.map(c => c.tier), ["ultrafast", "ultrafast"]);
});

test("a side thread pins one validated checkpoint without serializing it or reusing the parent session", async t => {
	const { session, runtime, manager, owner, calls } = await fixture(t, { fast: true });
	const fork = manager.getLeafId()!;
	await session.compact();
	const branch = manager.getLeafId()!;
	const snapshot = prepareSideContext(runtime, owner, manager.buildSessionProjection());
	assert.ok(snapshot.onPayload);
	assert.doesNotMatch(JSON.stringify(snapshot), /checkpoint-r1|Native Codex|old history/);
	assert.match(JSON.stringify(snapshot), /recent message/);
	const data = { model: owner.id, input: [{ role: "developer" }, { role: "user" }] };
	const before = structuredClone(data);
	const opts = { sessionId: "side", onPayload: snapshot.onPayload, cacheRetention: "none" as const, transport: "sse" as const };
	const context = { messages: [{ role: "user" as const, content: "side question", timestamp: 5 }] };
	await runtime.complete(owner, context, opts);
	assert.equal(manager.getLeafId(), branch);
	manager.branch(fork);
	assert.equal(prepareSideContext(runtime, owner, manager.buildSessionProjection()).onPayload, undefined);
	await runtime.complete(owner, context, opts);
	for (const request of calls.slice(1)) {
		assert.equal(request.tier, undefined);
		assert.equal(request.input.filter(i => i.encrypted_content === "checkpoint-r1").length, 1);
		assert.doesNotMatch(JSON.stringify(request), /Native Codex|compaction_trigger/);
	}
	const item = { type: "compaction", encrypted_content: "checkpoint-r1" };
	assert.deepEqual(await snapshot.onPayload(data, owner), { ...data, input: [data.input[0], item, data.input[1]] });
	assert.deepEqual(data, before);
});

test("checkpoint validation and final dispatch both guard the owner, model and input position", async t => {
	const { session, runtime, manager, owner, other, calls } = await fixture(t);
	await session.compact();
	const view = manager.buildSessionProjection();
	const { onPayload } = prepareSideContext(runtime, owner, view);
	assert.ok(onPayload);
	const body = { model: owner.id, input: [{ role: "user" }] };
	for (const target of [other, { ...owner, baseUrl: "https://proxy.invalid" }, { ...owner, id: "gpt-other" }, { ...owner, api: "other" }]) {
		assert.throws(() => prepareSideContext(runtime, target, view), /Switch back/);
		assert.throws(() => onPayload(body, target), /route/);
	}
	assert.throws(() => onPayload({ ...body, model: "different" }, owner));
	assert.throws(() => onPayload({ ...body, input: [] }, owner));
	assert.throws(() => onPayload({ ...body, input: [...body.input, { type: "compaction" }] }, owner));
	const head = view.entries[0].sourceEntry;
	assert.ok(head.type === "compaction");
	for (const details of [undefined, { nativeCompact: { version: 1, provider: owner.provider, model: owner.id, item: {} } }]) {
		const broken = { ...view, entries: [{ ...view.entries[0], sourceEntry: { ...head, details } }] };
		assert.throws(() => prepareSideContext(runtime, owner, broken), /checkpoint/i);
	}
	assert.equal(calls.length, 1);
});

test("foreground replay refuses duplicate checkpoints and leftover triggers", async t => {
	const { session, manager, owner } = await fixture(t);
	await session.compact();
	const first = manager.buildSessionProjection().entries[0].sourceEntry;
	assert.ok(first.type === "compaction");
	const { nativeCompact: state } = first.details as { nativeCompact: NativeState };
	const [marker] = convertToLlm([{ role: "compactionSummary", summary: first.summary, tokensBefore: 0, timestamp: 0 }]);
	for (const type of ["compaction", "compaction_trigger", "compaction_summary"]) {
		const body = { model: owner.id, input: [marker, { type }] };
		assert.throws(() => replay(body, owner, state, first.summary), /checkpoint/i);
	}
});

test("manual, resume and repeated compaction: each prefix appears exactly once", async t => {
	const { session, calls, manager, open, notices } = await fixture(t);
	await session.compact();
	assert.equal(calls[0].input.at(-1)?.type, "compaction_trigger");
	assert.match(JSON.stringify(calls[0]), /old history/);
	assert.doesNotMatch(JSON.stringify(calls[0]), /recent message/);
	const log = JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getBranch()]));
	const resumed = await open(SessionManager.inMemory(manager.getCwd(), undefined, log));
	await resumed.prompt("next question");
	assert.equal(calls[1].input.filter(i => i.encrypted_content === "checkpoint-r1").length, 1);
	assert.match(JSON.stringify(calls[1]), /recent message/);
	assert.doesNotMatch(JSON.stringify(calls[1]), /old history|Native Codex|compaction_trigger/);
	await resumed.compact();
	assert.equal(calls[2].input.filter(i => i.type === "compaction").length, 1);
	await resumed.prompt("continue");
	assert.match(JSON.stringify(calls[3]), /checkpoint-r3/);
	assert.doesNotMatch(JSON.stringify(calls[3]), /checkpoint-r1|Native Codex/);
	assert.deepEqual(notices, []);
});

test("handoff asks only at first send; cancel is free; short tail becomes a portable Pi entry", async t => {
	const { session, manager, calls, control, other, notices } = await fixture(t);
	await session.compact();
	await session.setModel(other);
	assert.equal(control.prompts, 0);
	control.confirm = false;
	await session.prompt("cancelled");
	assert.equal(calls.length, 1);
	control.confirm = true;
	await session.prompt("new model");
	assert.equal(control.prompts, 2);
	assert.equal(calls.length, 3);
	assert.match(calls[1].url, /chatgpt.com/);
	assert.match(JSON.stringify(calls[1]), /checkpoint-r1/);
	assert.match(calls[2].url, /api.openai.com/);
	assert.match(JSON.stringify(calls[2]), /answer-r2/);
	assert.doesNotMatch(JSON.stringify(calls[2]), /encrypted_content|Native Codex|cancelled/);
	assert.equal(manager.buildContextEntries()[0].type, "compaction");
	assert.match(JSON.stringify(manager.buildSessionProjection().messages), /answer-r2/);
	await session.prompt("still portable");
	assert.equal(calls.length, 4);
	assert.deepEqual(notices, []);
});

test("changing the destination while confirming invalidates consent and allows a fresh retry", async t => {
	const { session, calls, control, owner, other, manager } = await fixture(t);
	await session.compact();
	await session.setModel(other);
	control.onConfirm = () => session.setModel(owner);
	await session.prompt("do not send this");
	assert.equal(calls.length, 1);
	assert.ok(manager.buildSessionProjection().messages.some(m => m.role === "compactionSummary"));
	control.onConfirm = undefined;
	await session.setModel(other);
	await session.prompt("retry on the expected model");
	assert.equal(control.prompts, 2);
	assert.equal(calls.length, 3);
	assert.doesNotMatch(JSON.stringify(calls), /do not send this/);
});

test("large handoff compacts on the source, persists a portable summary and keeps the recent tail", async t => {
	const { session, calls, manager, other, control, notices } = await fixture(t, { targetKeep: 6 });
	await session.compact();
	await session.prompt("intermediate exchange");
	await session.setModel(other);
	await session.prompt("ask on new provider");
	assert.equal(control.prompts, 1);
	assert.equal(calls.length, 4, notices.join("\n"));
	assert.match(JSON.stringify(calls[2]), /checkpoint-r1/);
	assert.match(JSON.stringify(calls[2]), /recent message/);
	assert.doesNotMatch(JSON.stringify(calls[2]), /ask on new provider/);
	assert.match(JSON.stringify(calls[3]), /answer-r3/);
	assert.doesNotMatch(JSON.stringify(calls[3]), /checkpoint-r1|Native Codex|recent message/);
	assert.match(JSON.stringify(manager.buildSessionProjection().messages), /answer-r3/);
	assert.deepEqual(notices, []);
});

test("custom focus uses Pi's text summary and preserves the native checkpoint as input", async t => {
	const { session, calls, manager } = await fixture(t);
	await session.compact();
	await session.prompt("continue here");
	await session.compact("Keep the schema");
	assert.match(JSON.stringify(calls[2]), /Keep the schema/);
	assert.match(JSON.stringify(calls[2]), /checkpoint-r1/);
	assert.doesNotMatch(JSON.stringify(calls[2]), /compaction_trigger/);
	assert.match(JSON.stringify(manager.buildSessionProjection().messages), /answer-r3/);
});

test("automatic threshold uses the native protocol", async t => {
	const { session, calls, notices } = await fixture(t, { auto: true });
	await session.prompt("long history ".repeat(90));
	assert.ok(calls.some(c => c.input.at(-1)?.type === "compaction_trigger"), notices.join("\n"));
	assert.deepEqual(notices, []);
});

test("an older branch and a non-Codex model do not inherit a sibling's checkpoint", async t => {
	const { session, calls, manager, other, control, open } = await fixture(t, { targetKeep: 6 });
	const fork = manager.getLeafId()!;
	await session.compact();
	manager.branch(fork);
	const branch = await open(manager);
	await branch.setModel(other);
	await branch.prompt("branch question");
	assert.equal(control.prompts, 0);
	assert.match(JSON.stringify(calls[1]), /old history/);
	assert.doesNotMatch(JSON.stringify(calls[1]), /checkpoint-r1|Native Codex/);
	await branch.compact();
	assert.doesNotMatch(JSON.stringify(calls[2]), /compaction_trigger/);
});

test("failed source handoff never sends the prompt to the target or replaces the checkpoint", async t => {
	const { session, calls, control, manager, other } = await fixture(t);
	await session.compact();
	await session.setModel(other);
	const before = manager.getLeafId();
	control.complete = false;
	await session.prompt("do not send");
	assert.equal(manager.getLeafId(), before);
	assert.equal(calls.length, 2);
	assert.ok(calls.every(c => c.url.includes("chatgpt.com")));
	assert.doesNotMatch(JSON.stringify(calls), /do not send/);
});

test("a failed second compaction still replays the last good checkpoint", async t => {
	const { session, calls, control, manager } = await fixture(t);
	await session.compact();
	await session.prompt("second input");
	const before = manager.getLeafId();
	control.count = 0;
	await assert.rejects(session.compact(), /cancelled/);
	assert.equal(manager.getLeafId(), before);
	await session.prompt("retry");
	assert.match(JSON.stringify(calls.at(-1)), /checkpoint-r1/);
	assert.match(JSON.stringify(calls.at(-1)), /second input/);
});

test("a previous Pi text summary and tool call/result stay together in the native prefix", async t => {
	const { manager, open, calls, owner } = await fixture(t);
	manager.appendCompaction("portable history", manager.getLeafId()!, 500);
	manager.appendMessage({
		role: "assistant", model: owner.id, api: owner.api, provider: owner.provider, stopReason: "toolUse", timestamp: 3,
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "test.txt" } }],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	manager.appendMessage({ role: "toolResult", toolCallId: "call_1", toolName: "read", isError: false, timestamp: 4,
		content: [{ type: "text", text: "observed output" }] });
	manager.appendMessage({ role: "user", content: "keep this latest question", timestamp: 5 });
	const session = await open(manager);
	await session.compact();
	assert.match(JSON.stringify(calls[0]), /portable history/);
	assert.doesNotMatch(JSON.stringify(calls[0]), /old history|latest question/);
	const pair = calls[0].input.filter(i => i.type === "function_call" || i.type === "function_call_output");
	assert.deepEqual(pair.map(i => i.type), ["function_call", "function_call_output"]);
	assert.equal(pair[0].call_id, pair[1].call_id);
	assert.match(JSON.stringify(pair), /observed output/);
});

test("missing, ambiguous and truncated results do not replace history", async t => {
	const { session, manager, control, calls } = await fixture(t);
	const before = manager.getLeafId();
	for (const count of [0, 2, 1]) {
		control.count = count;
		control.complete = count !== 1;
		await assert.rejects(session.compact(), /cancelled/);
		assert.equal(manager.getLeafId(), before);
		assert.equal(calls.at(-1)?.input.at(-1)?.type, "compaction_trigger");
	}
});
