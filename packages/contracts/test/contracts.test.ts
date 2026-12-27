import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { capabilities, type CapableProvider, footerStatuses, isWorker, prepareSideContext, providerCapabilities, statusPublisher } from "../dist/index.js";

test("provider identity survives Pi model overlays, module duplication and re-registration, not removal", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-contract-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = builtinProviders().find(p => p.id === "openai")!;
	const model = source.getModels()[0];
	const modelsPath = join(dir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: {
		[source.id]: { modelOverrides: { [model.id]: { contextWindow: 123000 } } },
	} }));
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath, modelsStorePath: join(dir, "store.json"), allowModelNetwork: false });
	t.after(() => runtime.dispose());
	const registry = new ModelRegistry(runtime);
	const copy = new URL("../dist/index.js?another-copy", import.meta.url);
	const other: typeof import("../dist/index.js") = await import(copy.href);
	assert.notEqual(other.providerCapabilities, providerCapabilities);
	assert.equal(other.capabilities, capabilities);
	const sm = SessionManager.inMemory(dir);
	const kept = sm.appendMessage({ role: "user", timestamp: 1, content: "kept" });
	sm.appendCompaction("opaque", kept, 300, { nativeCompact: { provider: source.id } }, true);
	const projection = sm.buildSessionProjection();
	const read = () => other.prepareSideContext(registry, model, projection);
	assert.throws(read, /original provider/);
	const register = (value: string) => {
		const provider: CapableProvider = { ...source, [capabilities]: { prepareSideContext: () => () => value } };
		registry.registerProvider(provider);
	};
	register("first");
	assert.equal(registry.find(source.id, model.id)?.contextWindow, 123000);
	assert.equal(read().onPayload?.({}, model), "first");
	assert.deepEqual(read().messages.map(m => m.role), ["user"]);
	register("second");
	assert.equal(read().onPayload?.({}, model), "second");
	registry.unregisterProvider(source.id);
	assert.equal(providerCapabilities(registry, source.id), undefined);
	assert.throws(read, /original provider/);
});

test("no probing of other providers, no resurrecting superseded checkpoints or altering ordinary summaries", () => {
	const sm = SessionManager.inMemory();
	const kept = sm.appendMessage({ role: "user", timestamp: 1, content: "kept" });
	const model = { provider: "example", api: "local", baseUrl: "file:", id: "local" };
	const registry = { getRegisteredNativeProvider() { throw new Error("unexpected lookup"); } };
	const read = () => prepareSideContext(registry, model, sm.buildSessionProjection());
	assert.equal(read().onPayload, undefined);
	sm.appendCompaction("unreadable", kept, 100, { nativeCompact: {} }, true);
	assert.throws(read, /owner/);
	sm.appendCompaction("private", kept, 100, { nativeCompact: { provider: "other" } }, true);
	assert.throws(read, /original provider/);
	sm.appendCompaction("portable", kept, 100);
	assert.deepEqual(read().messages, sm.buildSessionProjection().messages);
	sm.appendCompaction("portable from extension", kept, 100, { files: [] }, true);
	const plain = prepareSideContext({ getRegisteredNativeProvider: () => undefined }, model, sm.buildSessionProjection());
	assert.deepEqual(plain.messages, sm.buildSessionProjection().messages);
});

test("footer slots isolate concurrent publishers and retain unrelated statuses", () => {
	const entries = new Map([["branch", "on main"], ["speed", "unrelated"]]);
	const ctx = { ui: { setStatus(key: string, value?: string) {
		if (value) entries.set(key, value);
		else entries.delete(key);
	} } };
	const alpha = statusPublisher("usage");
	const beta = statusPublisher("usage");
	const speed = statusPublisher("speed");
	alpha(ctx, "alpha", "7d 42%");
	beta(ctx, "beta", "5h 10%");
	speed(ctx, "alpha", "fast");
	const other = [["branch", "on main"], ["speed", "unrelated"]];
	assert.deepEqual(footerStatuses(entries, "alpha"), { speed: "fast", usage: "7d 42%", other });
	assert.deepEqual(footerStatuses(entries, "beta"), { speed: undefined, usage: "5h 10%", other });
	alpha(ctx, undefined);
	speed(ctx, "beta", "fast");
	assert.deepEqual(footerStatuses(entries, "alpha"), { speed: undefined, usage: undefined, other });
	assert.equal(footerStatuses(entries, "beta").usage, "5h 10%");
	beta(ctx, undefined);
	speed(ctx, undefined);
	assert.deepEqual([...entries], other);
});

test("worker role applies to both process families, including existing launchers", () => {
	assert.equal(isWorker({}), false);
	assert.equal(isWorker({ PI_AGENT_ROLE: "worker" }), true);
	assert.equal(isWorker({ PI_SUBAGENT_ID: "a" }), true);
	assert.equal(isWorker({ PI_SWARM_MEMBER: "b" }), true);
});
