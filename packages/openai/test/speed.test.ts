import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSpeed } from "../src/speed.ts";
import { tiers } from "../src/capabilities.ts";
import { readPreferences, saveSpeed } from "../src/preferences.ts";

const codex = { baseUrl: "https://chatgpt.com/backend-api", provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.2-sol" };
const api = { baseUrl: "https://api.openai.com/v1", provider: "openai", api: "openai-responses", id: codex.id };

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-speed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_ID: "" });
	const notices: string[] = [];
	let status: string | undefined;
	let selection: string | undefined;
	let title = "";
	let oauth = false;
	const ctx = { model: codex, modelRegistry: { isUsingOAuth: () => oauth }, mode: "tui", ui: {
		setStatus: (_: string, value: string) => { status = value; },
		notify: (text: string) => notices.push(text),
		select: (prompt: string) => { title = prompt; return selection; },
	} };
	type Handler = (event: unknown, context: typeof ctx) => any;
	const events = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	const speed = registerSpeed({
		on(name: string, handler: Handler) {
			events.set(name, handler);
			return () => events.delete(name);
		},
		registerCommand(name: string, command: { handler: Handler }) { commands.set(name, command.handler); },
	} as unknown as ExtensionAPI, () => oauth ? new Set(["priority"]) : undefined);
	let request: ReturnType<typeof speed.request>;
	const emit = (event: string, data = {}) => events.get(event)?.(data, ctx);
	emit("session_start");
	return {
		ctx, emit, notices, events, setOAuth(value: boolean) { oauth = value; }, path: join(dir, "speed.json"), get status() { return status; }, get title() { return title; },
		command(name: string, choice?: string) { selection = choice; return commands.get(name)!("", ctx); },
		model(model: typeof codex) { ctx.model = model; emit("model_select", { model }); },
		request(payload = {}) {
			request = speed.request(ctx.model);
			return request?.apply({ model: ctx.model.id, ...payload });
		},
		observe(data: unknown) { request?.observe(data); },
	};
}

test("tier mapping, per-provider persistence, switching, cancel and toggle off", async t => {
	const pi = fixture(t);
	assert.equal(pi.request(), undefined);
	await pi.command("fast");
	assert.deepEqual(pi.request({ input: [] }), { model: codex.id, input: [], service_tier: "priority" });
	pi.model(api);
	assert.equal(pi.status, undefined);
	await pi.command("fast");
	assert.equal(pi.request()?.service_tier, "fast");
	await pi.command("speed", "Ultrafast");
	await pi.command("speed");
	assert.equal(pi.request()?.service_tier, "ultrafast");
	pi.model(codex);
	assert.equal(pi.request()?.service_tier, "priority");
	await pi.command("fast");
	assert.equal(pi.request(), undefined);
	assert.deepEqual(pi.notices, []);
	assert.deepEqual(readPreferences(pi.path), { "openai/gpt-6.2-sol": "ultrafast" });
});

test("unknown routes, incompatible models, existing tiers and worker requests are untouched", async t => {
	const pi = fixture(t);
	for (const model of [{ ...api, provider: "gateway" }, { ...api, baseUrl: "https://example.test/v1" }, { ...api, api: "other" }, { ...api, id: "future" }]) {
		pi.model(model);
		await pi.command("fast");
		assert.equal(pi.request(), undefined);
		assert.equal(pi.status, undefined);
	}
	pi.model({ ...codex, id: "gpt-6.3-astra" });
	await pi.command("fast");
	await pi.command("ultrafast");
	assert.equal(pi.request()?.service_tier, "priority");
	assert.equal(pi.request({ service_tier: "flex" }), undefined);
	assert.equal(pi.request({ model: "other" }), undefined);
	pi.ctx.mode = "rpc";
	assert.equal(pi.request(), undefined);
	assert.ok(!pi.events.has("provider_stream_event"));
});

test("only matching responses confirm a tier, errors and downgraded tiers stay visible", async t => {
	const pi = fixture(t);
	await pi.command("ultrafast");
	for (const tier of ["default", "ultrafast"]) {
		pi.request();
		const data = { type: "response.completed", response: { service_tier: tier } };
		pi.emit("provider_stream_event", { provider: "other", model: codex.id, data });
		assert.equal(pi.status, "ultrafast");
		await pi.command("speed");
		assert.match(pi.title, /requested/);
		pi.observe(data);
		assert.equal(pi.status, "ultrafast");
		await pi.command("speed");
		assert.match(pi.title, tier === "default" ? /server: default/ : /confirmed$/);
		assert.ok(!pi.events.has("provider_stream_event"));
	}
	pi.request();
	pi.emit("message_end", { message: { role: "assistant", provider: codex.provider, model: codex.id, stopReason: "error", errorMessage: "invalid service_tier" } });
	assert.match(pi.notices.at(-1)!, /Standard/);
});

test("live and cached tiers override bootstrap only for their own authentication route", () => {
	const account = new Set(["priority"]);
	assert.deepEqual(tiers(codex, account), { fast: "priority" });
	assert.deepEqual(tiers(codex, new Set()), {});
	assert.deepEqual(tiers(api, account, true), { fast: "priority" });
	assert.deepEqual(tiers(api, undefined, true), {});
	assert.deepEqual(tiers(api, account, false), { fast: "fast", ultrafast: "ultrafast" });
	assert.deepEqual(tiers({ ...api, id: "unknown" }, account, false), {});
});

test("SIWC selections never turn on paid API acceleration or vice versa", async t => {
	const pi = fixture(t);
	pi.setOAuth(true);
	pi.model(api);
	await pi.command("fast");
	assert.equal(pi.request()?.service_tier, "priority");
	pi.setOAuth(false);
	pi.model(api);
	assert.equal(pi.request(), undefined);
	await pi.command("fast");
	assert.equal(pi.request()?.service_tier, "fast");
	pi.setOAuth(true);
	pi.model(api);
	assert.equal(pi.request()?.service_tier, "priority");
});

test("a concurrent writer or corrupted preferences cannot be overwritten", t => {
	const { path } = fixture(t);
	writeFileSync(path, "broken");
	assert.throws(() => saveSpeed(path, "one", "fast"));
	assert.equal(readFileSync(path, "utf8"), "broken");
	writeFileSync(path, "{}");
	writeFileSync(`${path}.lock`, "busy");
	assert.throws(() => saveSpeed(path, "two", "fast"), { code: "EEXIST" });
	assert.equal(readFileSync(`${path}.lock`, "utf8"), "busy");
});
