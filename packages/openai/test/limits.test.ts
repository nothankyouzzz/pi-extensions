import assert from "node:assert/strict";
import { test } from "node:test";
import { fromEvent, fromHeaders } from "../src/usage/limits.ts";
import { duration, remaining } from "../src/usage/panel.ts";
import { expires, quotaStore } from "../src/usage/store.ts";
import { registerUsage } from "../src/usage/index.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX, OPENAI } from "../src/routes.ts";

const now = 1_800_000_000_000;
const headers = {
	"X-Codex-Primary-Used-Percent": "18",
	"x-codex-primary-window-minutes": "300",
	"x-codex-primary-reset-at": String(now / 1000 + 80),
	"x-codex-secondary-used-percent": "36",
	"x-codex-secondary-window-minutes": "10080",
	"x-codex-other-primary-used-percent": "101",
	"x-codex-other-primary-window-minutes": "15",
};

test("normalize HTTP and WebSocket limits, variable window units and resets", () => {
	const limits = fromHeaders(headers, now);
	assert.deepEqual(limits.map(l => l.id), ["codex", "codex_other"]);
	assert.deepEqual(limits.flatMap(l => l.windows.map(w => [duration(w.minutes!), w.left])),
		[["5h", 82], ["7d", 64], ["15m", 0]]);
	assert.equal(expires(limits[0], limits[0].windows[0]), now + 80000);
	assert.equal(expires(limits[0], limits[0].windows[1]), now + 900000);
	const event = fromEvent({ type: "codex.rate_limits", metered_limit_name: "codex-other",
		rate_limits: { primary: { used_percent: 101, window_minutes: 15 } } }, now);
	assert.deepEqual(event, limits[1]);
	assert.equal(remaining(0.25), "<1%");
});

test("missing and malformed windows never imply a full balance or a fabricated duration", () => {
	for (const percent of ["", "NaN", "-1", "Infinity"]) assert.deepEqual(fromHeaders({ "x-codex-primary-used-percent": percent }), []);
	assert.equal(fromEvent({ type: "response.done", rate_limits: {} }), undefined);
	assert.equal(fromEvent({ type: "codex.rate_limits", limit_name: "\ninj", rate_limits: { primary: { used_percent: 2 } } }), undefined);
	assert.deepEqual(fromHeaders({ "x-codex-primary-used-percent": "0" }), []);
});

test("weekly-only accounts: ignore empty sibling slots on both transports", () => {
	const weekly = { minutes: 10080, left: 19, reset: now + 600000 };
	const http = fromHeaders({
		"x-codex-primary-used-percent": "81",
		"x-codex-primary-window-minutes": "10080",
		"x-codex-primary-reset-at": String(weekly.reset / 1000),
		"x-codex-secondary-used-percent": "0.0",
		"x-codex-secondary-window-minutes": "0",
	}, now);
	const ws = fromEvent({ type: "codex.rate_limits", rate_limits: {
		primary: { used_percent: 0, window_minutes: null, reset_at: 0 },
		secondary: { used_percent: 81, window_minutes: 10080, reset_at: weekly.reset / 1000 },
	} }, now);
	assert.deepEqual(http, [{ id: "codex", windows: [weekly], updated: now }]);
	assert.deepEqual(ws, http[0]);
});

test("keep genuine unused windows and partial readings with evidence of a limit", () => {
	const sample = (fields: object) => fromEvent({
		type: "codex.rate_limits", rate_limits: { primary: { used_percent: 0, ...fields } },
	}, now)?.windows[0];
	assert.equal(sample({}), undefined);
	assert.equal(sample({ window_minutes: 300 })?.left, 100);
	assert.equal(sample({ reset_at: now / 1000 + 1 })?.left, 100);
	assert.equal(sample({ used_percent: 20 })?.left, 80);
});

test("the quota store orders updates per pool and never exposes mutable readings", () => {
	let changes = 0;
	const store = quotaStore(() => changes++);
	const early = store.begin("one");
	const late = store.begin("one");
	const [pool, other] = fromHeaders(headers);
	late([{ ...pool, updated: now }]);
	early([pool, other]);
	assert.equal(store.get("codex")?.updated, now);
	assert.equal(store.get(other.id)?.id, other.id);
	const isolated = store.snapshot();
	isolated.pop();
	assert.equal(store.snapshot().length, 2);
	store.clear();
	store.begin("one");
	early([pool]);
	assert.equal(store.snapshot().length, 0);
	assert.equal(changes, 3);
});

test("quota disappears on reset, route change and credential change, including late events", t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const callbacks = new Map<string, (e: unknown, ctx: ExtensionContext) => void>();
	let footer: string | undefined;
	const usage = registerUsage({
		on(event: string, fn: () => void) { callbacks.set(event, fn); }, registerCommand() {},
	} as unknown as ExtensionAPI);
	const ctx = {
		mode: "tui", model: { provider: "openai-codex", baseUrl: CODEX, api: "openai-codex-responses" },
		ui: { setStatus(key: string, text?: string) { assert.equal(key, "provider.usage:openai-codex"); footer = text; } },
	} as unknown as ExtensionContext;
	callbacks.get("session_start")!({}, ctx);
	const report = usage.begin("a")!;
	report(fromHeaders(headers));
	assert.equal(footer, "5h 82% · 7d 64%");
	t.mock.timers.tick(80_001);
	assert.equal(footer, "7d 64%");
	callbacks.get("model_select")!({}, { ...ctx, model: { ...ctx.model!, baseUrl: OPENAI } });
	assert.equal(footer, undefined);
	callbacks.get("model_select")!({}, ctx);
	assert.equal(footer, "7d 64%");
	usage.begin("b");
	report(fromHeaders(headers));
	assert.equal(footer, undefined);
	const fresh = usage.begin("a")!;
	report(fromHeaders(headers));
	assert.equal(footer, undefined, "a prior login cannot repopulate the same account");
	fresh(fromHeaders(headers));
	const later = usage.begin("a")!;
	later(fromHeaders({ ...headers, "x-codex-secondary-used-percent": "40" }));
	fresh(fromHeaders(headers));
	assert.equal(footer, "7d 60%", "an older request cannot replace a newer snapshot");
	callbacks.get("session_shutdown")!({}, ctx);
});

test("session start resets quota readings, trend samples and the expiry timer", t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const callbacks = new Map<string, (e: unknown, ctx: ExtensionContext) => void>();
	let footer: string | undefined;
	const usage = registerUsage({
		on(event: string, fn: () => void) { callbacks.set(event, fn); }, registerCommand() {},
	} as unknown as ExtensionAPI);
	const ctx = {
		mode: "tui", model: { provider: "openai-codex", baseUrl: CODEX, api: "openai-codex-responses" },
		ui: { setStatus(key: string, text?: string) { assert.equal(key, "provider.usage:openai-codex"); footer = text; } },
	} as unknown as ExtensionContext;
	callbacks.get("session_start")!({}, ctx);
	const report = usage.begin("a")!;
	report(fromHeaders(headers));
	assert.equal(footer, "5h 82% · 7d 64%");
	assert.equal(usage.getUsage(ctx.model!)?.length, 2);
	callbacks.get("session_start")!({}, ctx);
	assert.equal(footer, undefined);
	assert.deepEqual(usage.getUsage(ctx.model!), []);
	report(fromHeaders(headers));
	assert.equal(footer, undefined, "an old callback cannot repopulate a restarted session");
	const fresh = usage.begin("a")!;
	fresh(fromHeaders(headers));
	assert.equal(footer, "5h 82% · 7d 64%");
	t.mock.timers.tick(80_001);
	assert.equal(footer, "7d 64%", "the new session's expiry timer still fires");
	callbacks.get("session_shutdown")!({}, ctx);
});
