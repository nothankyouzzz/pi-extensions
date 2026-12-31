import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { registerSpeed } from "../src/speed.ts";
import { tiers } from "../src/capabilities.ts";
import { readPreferences, saveSpeed } from "../src/preferences.ts";

const codex = { baseUrl: "https://chatgpt.com/backend-api", provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.2-sol" };
const api = { baseUrl: "https://api.openai.com/v1", provider: "openai", api: "openai-responses", id: codex.id };

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-speed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_ID: "", PI_AGENT_ROLE: "", PI_SWARM_MEMBER: "" });
	const notices: string[] = [];
	let status: string | undefined;
	let selection: string | undefined;
	let title = "";
	let oauth = false;
	let catalog: Set<string> | undefined;
	let wrap!: (current: AutocompleteProvider) => AutocompleteProvider;
	let registrations = 0;
	const ctx = { model: codex, modelRegistry: { isUsingOAuth: () => oauth }, mode: "tui", ui: {
		addAutocompleteProvider(factory: typeof wrap) { wrap = factory; registrations++; },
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
	} as unknown as ExtensionAPI, () => catalog ?? (oauth ? new Set(["priority"]) : undefined));
	let request: ReturnType<typeof speed.request>;
	const emit = (event: string, data = {}) => events.get(event)?.(data, ctx);
	emit("session_start");
	return {
		ctx, emit, notices, events, setOAuth(value: boolean) { oauth = value; }, path: join(dir, "speed.json"), get status() { return status; }, get title() { return title; },
		wrap, get registrations() { return registrations; },
		refresh(ids: string[]) { catalog = new Set(ids); speed.refresh(ctx.model.provider); },
		command(name: string, choice?: string) { selection = choice; return commands.get(name)!("", ctx); },
		model(model: typeof codex) { ctx.model = model; emit("model_select", { model }); },
		request(payload = {}) {
			request = speed.request(ctx.model);
			return request?.apply({ model: ctx.model.id, ...payload });
		},
		observe(data: unknown) { request?.observe(data); },
	};
}

test("one terminal wrapper follows model, catalog and login changes without hiding /speed", async t => {
	const pi = fixture(t);
	const provider = pi.wrap(new CombinedAutocompleteProvider(["speed", "fast", "ultrafast", "other"].map(name => ({ name })), "/"));
	const signal = new AbortController().signal;
	const names = async (prefix = "/") => (await provider.getSuggestions([prefix], 0, prefix.length, { signal }))?.items.map(i => i.value);
	assert.deepEqual(await names(), ["speed", "fast", "ultrafast", "other"]);
	pi.model({ ...codex, id: "gpt-6.3-astra" });
	assert.deepEqual(await names(), ["speed", "fast", "other"]);
	assert.deepEqual(await names("/fas"), ["fast"]);
	pi.refresh(["ultrafast"]);
	assert.deepEqual(await names(), ["speed", "ultrafast", "other"]);
	assert.deepEqual(await names("/fas"), ["ultrafast"]);
	assert.equal(await names("/fast"), undefined, "Enter must not apply a different fuzzy match");
	await pi.command("fast");
	assert.match(pi.notices.at(-1)!, /Fast mode is unavailable/);
	assert.equal(pi.request(), undefined);
	pi.refresh([]);
	assert.deepEqual(await names(), ["speed", "other"]);
	pi.model(api);
	assert.deepEqual(await names(), ["speed", "fast", "ultrafast", "other"]);
	pi.setOAuth(true);
	assert.deepEqual(await names(), ["speed", "other"]);
	pi.refresh(["priority"]);
	assert.deepEqual(await names(), ["speed", "fast", "other"]);
	pi.model({ ...api, baseUrl: "https://example.test/v1" });
	assert.deepEqual(await names(), ["speed", "other"]);
	assert.equal(pi.registrations, 1);
	const late = names();
	pi.emit("session_shutdown");
	assert.equal(await late, undefined);
});

test("speed filtering preserves other providers, argument menus, forced paths and completion methods", async t => {
	const pi = fixture(t);
	pi.refresh([]);
	const result = { prefix: "/", items: [{ value: "fast", label: "file" }, { value: "fast:2", label: "other" }] };
	const base: AutocompleteProvider = {
		triggerCharacters: ["#"], async getSuggestions() { return result; },
		applyCompletion(lines, cursorLine, cursorCol) { assert.equal(this, base); return { lines, cursorLine, cursorCol }; },
		shouldTriggerFileCompletion() { assert.equal(this, base); return false; },
	};
	const wrapped = pi.wrap(base);
	const signal = new AbortController().signal;
	assert.equal(await wrapped.getSuggestions(["/model /"], 0, 8, { signal }), result);
	assert.equal(await wrapped.getSuggestions(["/"], 0, 1, { signal, force: true }), result);
	assert.deepEqual((await wrapped.getSuggestions(["/"], 0, 1, { signal }))?.items, [result.items[1]]);
	assert.equal(result.items.length, 2);
	assert.deepEqual(wrapped.triggerCharacters, ["#"]);
	assert.equal(wrapped.shouldTriggerFileCompletion?.([""], 0, 0), false);
	assert.deepEqual(wrapped.applyCompletion(["/"], 0, 1, result.items[1], "/"), { lines: ["/"], cursorLine: 0, cursorCol: 1 });
});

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

test("explicit worker speed has no commands or preferences and rechecks tiers before dispatch", t => {
	t.mock.property(process, "env", { ...process.env, PI_AGENT_ROLE: "worker", PI_TEAM_ID: "reader", PI_WORKER_SPEED: "ultrafast" });
	let available = new Set(["ultrafast"]);
	const ctx = { mode: "rpc", model: codex, modelRegistry: { isUsingOAuth: () => false } };
	const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
	const control = registerSpeed({ on: handlers.set.bind(handlers), registerCommand: assert.fail } as unknown as ExtensionAPI,
		() => available);
	handlers.get("session_start")!({}, ctx);
	assert.equal(control.getSpeed(codex)?.selected, "ultrafast");
	assert.equal(control.getSpeed({ ...codex, baseUrl: "https://example.test/" }), undefined);
	const body = { model: codex.id };
	assert.equal(control.request(codex)?.apply(body)?.service_tier, "ultrafast");
	assert.throws(() => control.request(codex)?.apply({ ...body, service_tier: "flex" }), /Conflicting/);
	const pending = control.request(codex)!;
	available = new Set(["priority"]);
	control.refresh(codex.provider);
	assert.equal(control.getSpeed(codex), undefined);
	assert.throws(() => pending.apply(body), /unavailable/);
	available.add("ultrafast");
	assert.equal(control.getSpeed(codex)?.selected, "ultrafast");
	handlers.get("session_shutdown")!({}, ctx);
	assert.throws(() => pending.apply(body), /unavailable/);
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
