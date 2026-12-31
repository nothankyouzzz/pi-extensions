import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { branchScope, sessionGuard } from "../src/session.ts";
import { deliveryQueue } from "../src/inbox.ts";

function events() {
	const listeners = new Map<string, (event: unknown, ctx?: ExtensionContext) => unknown>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx?: ExtensionContext) => unknown) {
			listeners.set(name, handler);
			return () => listeners.delete(name);
		},
	} as unknown as ExtensionAPI;
	return { pi, emit: (name: string, event = {}) => listeners.get(name)?.(event, {} as ExtensionContext) };
}

test("scope closes the old branch before publishing a replacement; late initialization cannot reattach", async () => {
	const h = events();
	const active: string[] = [];
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	const branch = branchScope(h.pi, async (_, reason, signal) => {
		if (reason === "session") await wait;
		if (!signal.aborted) active.push(reason);
	});
	const pending = h.emit("session_start");
	const old = branch();
	h.emit("session_tree", { oldLeafId: "a", newLeafId: "a" });
	assert.equal(branch(), old);
	h.emit("session_compact");
	assert.ok(!old.aborted);
	await h.emit("session_tree", { oldLeafId: "a", newLeafId: "b" });
	assert.ok(old.aborted);
	release();
	await pending;
	assert.deepEqual(active, ["tree"]);
	const current = branch();
	await h.emit("session_shutdown");
	assert.ok(current.aborted && branch().aborted);
	await h.emit("session_start");
	assert.ok(!branch().aborted);
});

test("operation cancellation does not invalidate a branch, navigation cancels all outstanding operations", () => {
	const h = events();
	const capture = sessionGuard(h.pi);
	const ctrl = new AbortController();
	const ctx = { cwd: "here", sessionManager: { getSessionId: () => "one" } } as ExtensionContext;
	const a = capture({ ...ctx, signal: ctrl.signal })!;
	const b = capture(ctx)!;
	ctrl.abort();
	assert.ok(a.ioSignal.aborted && b.current() && !b.ioSignal.aborted);
	h.emit("session_tree", { oldLeafId: "a", newLeafId: "b" });
	assert.ok(!b.current() && b.ioSignal.aborted);
	h.emit("session_shutdown");
	assert.equal(capture(ctx), undefined);
});

test("inbox reports overflow even when all retained items were consumed explicitly", () => {
	const h = events();
	const inbox = deliveryQueue<string>(h.pi, {
		idle: "next_prompt", customType: "test", overflow: n => n + " omitted",
	}, () => item => item);
	for (let i = 0; i < 67; i++) inbox.enqueue(String(i), "result " + i);
	assert.equal(inbox.keys().length, 64);
	for (const key of inbox.keys()) inbox.consume(key);
	assert.deepEqual(h.emit("before_agent_start"), { message: { content: "3 omitted", customType: "test", display: true } });
	assert.equal(h.emit("before_agent_start"), undefined);
	assert.equal(h.emit("turn_end"), undefined);
});
