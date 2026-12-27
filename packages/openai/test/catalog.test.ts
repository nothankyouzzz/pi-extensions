import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { OAuthCredential, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import openai from "../src/index.ts";
import { CODEX, OPENAI } from "../src/routes.ts";
import { Catalog } from "../src/catalog/index.ts";
import { tiers } from "../src/capabilities.ts";

beforeEach(t => {
	assert.ok("mock" in t);
	const dir = mkdtempSync(join(tmpdir(), "pi-catalog-"));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir, PI_AGENT_ROLE: "", PI_SWARM_MEMBER: "", PI_SUBAGENT_ID: "",
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
});

function providers() {
	const registered = new Map<string, Provider>();
	openai({
		on() {}, registerCommand() {}, registerMarkdownTransformer() {},
		registerProvider(p: Provider) { registered.set(p.id, p); },
	} as unknown as ExtensionAPI);
	return registered;
}

const auth: OAuthCredential = { type: "oauth", access: "fixture", accountId: "local", refresh: "fixture", expires: Date.now() + 60000 };
function context(baseUrl: string, extra?: Partial<RefreshModelsContext>): RefreshModelsContext {
	return {
		baseUrl, signal: new AbortController().signal, allowNetwork: true, credential: auth,
		async publish({ update, persist }) {
			assert.equal(persist, undefined);
			update?.();
			return true;
		},
		...extra,
	};
}

const info = {
	slug: "gpt-6.3-astra", visibility: "list", context_window: 272000, max_context_window: 872000,
	effective_context_window_percent: 95, service_tiers: [{ id: "priority" }],
	supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
};

test("same IDs, native authentication, scoped catalog, model projection and hidden models for resume", async t => {
	const registered = providers();
	assert.deepEqual([...registered.keys()].sort(), ["openai", "openai-codex"]);
	const provider = registered.get("openai-codex")!;
	assert.ok(provider.auth.oauth);
	assert.equal(provider.auth.apiKey, undefined);
	const old = provider.getModels().find(m => m.id === info.slug)!;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const headers = new Headers(init.headers);
		assert.match(url, /^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=/);
		assert.equal(init.redirect, "error");
		assert.equal(headers.get("originator"), "pi");
		assert.match(headers.get("user-agent")!, /^pi\//);
		assert.equal(headers.get("chatgpt-account-id"), "local");
		return Response.json({ models: [{ ...info, max_output_tokens: 4096 },
			{ ...info, slug: "gpt-new", input_modalities: ["text"], baseUrl: "https://example.invalid", headers: {bad: "header"} },
			{ ...info, slug: "gpt-hidden", visibility: "hide" },
		] });
	});
	await provider.refreshModels!(context(CODEX));
	const all = provider.getModels();
	const available = provider.filterModels!(all, auth);
	assert.deepEqual(available.map(m => m.id), [info.slug, "gpt-new"]);
	assert.ok(all.length > 2);
	const [known, added] = available;
	assert.equal(known.contextWindow, 258400);
	assert.equal(known.maxTokens, 4096);
	assert.deepEqual(known.cost, old.cost);
	assert.equal(known.thinkingLevelMap?.xhigh, null);
	assert.equal(known.thinkingLevelMap?.medium, "medium");
	assert.equal(added.baseUrl, CODEX);
	assert.equal(added.headers, undefined);
	assert.deepEqual(added.input, ["text"]);
	await provider.refreshModels!(context(CODEX, { allowNetwork: false, credential: { ...auth, access: "another" } }));
	assert.ok(!provider.getModels().some(m => m.id === "gpt-new"));
});

test("SIWC only uses the public account catalog; API keys retain built-ins and classifiers", async t => {
	const provider = providers().get("openai")!;
	assert.ok(provider.auth.apiKey && provider.auth.oauth && provider.classify);
	const api = { type: "api_key" as const, key: "sk-local" };
	const calls = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		assert.equal(url, OPENAI + "/models");
		assert.ok(!new Headers(init.headers).has("chatgpt-account-id"));
		return Response.json({ models: [info] });
	});
	await provider.refreshModels!(context(OPENAI, { credential: api }));
	await provider.refreshModels!(context("https://proxy.invalid"));
	await provider.refreshModels!(context(OPENAI, { allowNetwork: false }));
	assert.equal(calls.mock.callCount(), 0);
	await provider.refreshModels!(context(OPENAI));
	assert.equal(calls.mock.callCount(), 1);
	assert.deepEqual(provider.filterAllModels!(provider.getAllModels!(), auth).map(m => m.id), [info.slug]);
	await provider.refreshModels!(context(OPENAI, { credential: api }));
	assert.ok(provider.filterAllModels!(provider.getAllModels!(), api).some(m => m.type === "classifier"));
});

test("reload uses only the last accepted, sanitized catalog for this exact login", async t => {
	const open = () => new Catalog(providers().get("openai-codex")!, () => {});
	const path = join(process.env.PI_CODING_AGENT_DIR!, "cache", "pi-openai", "openai-codex.json");
	const credential = { ...auth, access: "fixture-bearer", accountId: "workspace-A", clientId: "client-A" };
	const offline = (overrides = {}) => context(CODEX, { credential: { ...credential, ...overrides }, allowNetwork: false });
	const network = t.mock.method(globalThis, "fetch", async () => Response.json({
		models: [{ ...info, slug: "gpt-next", instructions: "do-not-store", headers: { secret: "do-not-store" },
			service_tiers: [{ id: "ultrafast", description: "do-not-store" }], input_modalities: ["text", "image"] }],
	}, { headers: { etag: "private-server-tag" } }));
	const original = open();
	await original.refresh(context(CODEX, { credential }));
	const data = readFileSync(path, "utf8");
	assert.doesNotMatch(data, /fixture-bearer|workspace-A|client-A|do-not-store|private-server-tag/);
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
	const restored = open();
	await restored.refresh(offline());
	assert.deepEqual(restored.all(), original.all());
	assert.ok(restored.tiers("gpt-next")?.has("ultrafast"));
	assert.equal(restored.tiers(info.slug)?.size, 0);
	for (const change of [{ access: "different" }, { accountId: "workspace-B" }, { clientId: "client-B" }]) {
		await restored.refresh(offline(change));
		assert.equal(restored.tiers("gpt-next"), undefined);
		assert.ok(!restored.all().some(m => m.id === "gpt-next"));
	}
	assert.equal(network.mock.callCount(), 1);
	network.mock.mockImplementation(async () => { throw new Error("offline"); });
	const failed = open();
	await assert.rejects(failed.refresh(context(CODEX, { credential })), /offline/);
	assert.ok(failed.tiers("gpt-next")?.has("ultrafast"));
	for (const raw of ["invalid", JSON.stringify({ ...JSON.parse(data), models: [] }),
		JSON.stringify({ ...JSON.parse(data), checked: Date.now() - 86400001 })]) {
		writeFileSync(path, raw);
		const fallback = open();
		await fallback.refresh(offline());
		assert.equal(fallback.tiers("gpt-next"), undefined);
	}
});

test("network failure and cancellation keep the catalog without sharing it with another account", async t => {
	const provider = providers().get("openai-codex")!;
	const catalog = new Catalog(provider, () => {});
	const controller = new AbortController();
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		calls++;
		if (calls === 1) return Response.json({ models: [info] });
		if (calls === 2) {
			controller.abort();
			init.signal!.throwIfAborted();
		}
		return new Response("private response", { status: 503 });
	});
	await catalog.refresh(context(CODEX));
	await assert.rejects(catalog.refresh(context(CODEX, { force: true, signal: controller.signal })), { name: "AbortError" });
	await assert.rejects(catalog.refresh(context(CODEX, { force: true })), { message: "OpenAI Codex model list: HTTP 503" });
	assert.ok(catalog.tiers(info.slug)?.has("priority"));
	await assert.rejects(catalog.refresh(context(CODEX, { credential: { ...auth, access: "new" } })), /503/);
	assert.equal(catalog.tiers(info.slug), undefined);
});

test("catalog honors TTL, revalidation, generation checks, malformed replies, abort and logout", async t => {
	const provider = providers().get("openai-codex")!;
	const catalog = new Catalog(provider, () => {});
	const model = provider.getModels().find(m => m.id === info.slug)!;
	let attempt = 0;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		if (++attempt > 1) assert.equal(new Headers(init.headers).get("If-None-Match"), '"v1"');
		if (attempt === 2) return new Response(null, { status: 304 });
		if (attempt === 3) return Response.json({ models: [] });
		return Response.json({ models: [{ ...info, service_tiers: attempt === 1 ? [] : [{ id: "ultrafast" }] }] },
			{ headers: { etag: '"v1"' } });
	});
	await catalog.refresh(context(CODEX));
	await catalog.refresh(context(CODEX));
	assert.equal(attempt, 1);
	assert.deepEqual(tiers({ ...model, id: "gpt-6.2-sol" }, catalog.tiers("gpt-6.2-sol")), {});
	assert.deepEqual(tiers(model, catalog.tiers(model.id)), {});
	await catalog.refresh(context(CODEX, { force: true }));
	await assert.rejects(catalog.refresh(context(CODEX, { force: true })), /No usable/);
	await catalog.refresh(context(CODEX, { publish: async () => false, force: true }));
	await catalog.refresh(context(CODEX, { signal: AbortSignal.abort(), force: true }));
	assert.equal(attempt, 4);
	const restored = new Catalog(provider, () => {});
	await restored.refresh(context(CODEX, { allowNetwork: false }));
	assert.equal(restored.tiers(info.slug)?.size, 0, "discarded publication must not replace disk state");
	assert.deepEqual(tiers(model, catalog.tiers(model.id)), {});
	await catalog.refresh(context(CODEX, { force: true }));
	assert.deepEqual(tiers(model, catalog.tiers(model.id)), { ultrafast: "ultrafast" });
	await catalog.refresh(context(CODEX, { credential: undefined }));
	assert.equal(catalog.tiers(model.id), undefined);
});
