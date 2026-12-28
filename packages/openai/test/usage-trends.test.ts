import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { capabilities, type QuotaPool } from "@nothankyouzzz/pi-contracts";
import { fromEvent, fromHeaders } from "../src/usage/limits.ts";
import { movement, showUsage } from "../src/usage/panel.ts";
import { quotaStore } from "../src/usage/store.ts";
import { CODEX } from "../src/routes.ts";
import { assertFits, theme } from "../../../test-utils/tui.ts";

const now = 1_800_000_000_000;

test("store keeps one bounded immutable prior pool and matches unique durations across partial requests", () => {
	let changes = 0;
	const store = quotaStore(() => changes++);
	const resetPrimary = now + 80_000;
	const resetWeekly = now + 600_000;
	const full = (primaryUsed: number, weeklyUsed: number, at: number) => fromHeaders({
		"x-codex-primary-used-percent": String(primaryUsed),
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String(resetPrimary / 1000),
		"x-codex-secondary-used-percent": String(weeklyUsed),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(resetWeekly / 1000),
	}, at)[0];
	const weekly = (used: number, at: number) => fromHeaders({
		"x-codex-secondary-used-percent": String(used),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(resetWeekly / 1000),
	}, at)[0];

	const first = store.begin("acct");
	first([full(15, 36, now - 240_000)]);
	assert.equal(store.capture(store.snapshot())[0].prior, undefined);

	const second = store.begin("acct");
	const partial = weekly(40, now);
	second([partial]);
	assert.deepEqual(partial.windows.map(w => [w.minutes, w.left]), [[10080, 60]]);
	let captured = store.capture([partial]);
	assert.deepEqual(captured[0].prior?.windows.map(w => [w.minutes, w.left]), [[300, 85], [10080, 64]]);
	assert.ok(Object.isFrozen(store.get("codex")));
	assert.ok(Object.isFrozen(store.get("codex")!.windows));
	assert.ok(Object.isFrozen(store.get("codex")!.windows[0]));
	const mutated = captured[0].prior!.windows[0] as unknown as { left: number };
	mutated.left = 1;
	assert.equal(store.capture([partial])[0].prior!.windows[0].left, 85, "captured prior is detached");

	// A sibling arriving later in the same request must not lose its prior.
	second([full(20, 44, now + 60_000)]);
	const merged = store.get("codex")!;
	assert.deepEqual(Object.fromEntries(merged.windows.map(w => [w.minutes!, w.left])), { 300: 80, 10080: 56 });
	captured = store.capture([merged]);
	assert.deepEqual(captured[0].prior?.windows.map(w => [w.minutes, w.left]), [[300, 85], [10080, 64]]);

	const third = store.begin("acct");
	const next = full(21, 42, now + 120_000);
	third([next]);
	assert.deepEqual(Object.fromEntries(store.capture([next])[0].prior!.windows.map(w => [w.minutes!, w.left])), { 300: 80, 10080: 56 });

	// A changed reset timestamp stays comparable only as a detected boundary.
	const boundary = store.begin("acct");
	const nextReset = resetPrimary + 300_000;
	const shifted = { id: "codex", updated: now + 180_000, windows: [{ minutes: 300, left: 80, reset: nextReset }] };
	boundary([shifted]);
	const priorBoundary = store.capture([shifted])[0].prior!;
	assert.equal(priorBoundary.windows[0].reset, resetPrimary);
	assert.equal(priorBoundary.updated, now + 120_000);
	assert.equal(priorBoundary.windows[0].left, 79);

	// A changed duration has no unique prior match for the new window.
	const durationChange = store.begin("acct");
	const short = { id: "codex", updated: now + 240_000, windows: [{ minutes: 60, left: 90, reset: nextReset }] };
	durationChange([short]);
	assert.equal(store.capture([short])[0].prior?.windows[0].minutes, 300);

	// Login changes, explicit clears and retained old callbacks cannot leak prior pools.
	const old = store.begin("next-login");
	store.begin("other");
	old([{ id: "codex", updated: now, windows: [{ minutes: 300, left: 40, reset: nextReset }] }]);
	assert.equal(store.get("codex"), undefined);
	const login = store.begin("acct");
	login([{ id: "codex", updated: now, windows: [{ minutes: 300, left: 50, reset: nextReset }] }]);
	const relogin = store.capture(store.snapshot())[0];
	assert.equal(relogin.prior, undefined);
	assert.equal(relogin.pool.windows[0].left, 50);
	store.clear();
	assert.deepEqual(store.snapshot(), []);
	assert.equal(store.capture([relogin.pool])[0].prior, undefined);
	assert.ok(changes > 0);

	// Memory stays bounded across many server-supplied pool names.
	const many = store.begin("bounded");
	for (let i = 0; i < 45; i++) many([{ id: `pool_${i}`, updated: now, windows: [{ minutes: 15, left: i }] }]);
	assert.equal(store.snapshot().length, 32);
	assert.equal(store.get("pool_0"), undefined);
	assert.equal(store.get("pool_44")?.windows[0].left, 44);
});

test("movement compares only readings from the same window and never invents direction or cause", () => {
	const reset = now + 3_600_000;
	const current = (left: number, at = now) => ({ id: "codex", updated: at, windows: [{ minutes: 300, left, reset }] });
	const previous = (left: number, overrides: Partial<{ minutes: number; reset: number; updated: number }> = {}) => ({
		left, minutes: 300, reset, updated: now - 240_000, ...overrides,
	});
	const window = current(82).windows[0];
	assert.equal(movement(current(82), window, undefined, now, 66), "       No previous reading in this window");
	assert.equal(movement(current(82), window, previous(85), now, 66),
		"       Remaining -3 pts vs previous reading 85% (4m ago)");
	assert.equal(movement(current(82), window, previous(85), now, 30), "       -3 pts vs 85% (4m ago)");
	assert.equal(movement(current(82), window, previous(82, { updated: now - 60_000 }), now, 66),
		"       No change since previous reading (1m ago)");
	assert.equal(movement(current(82), window, previous(85, { reset: reset + 1 }), now, 66),
		"       New window since previous reading · no within-window comparison");
	assert.equal(movement(current(82), window, { left: 85, minutes: 300, updated: now - 60_000 }, now, 66),
		"       Reset time changed since previous reading · no comparison");
	assert.equal(movement(current(82), window, previous(85, { reset: now - 1 }), now, 66),
		"       New window since previous reading · no within-window comparison");
	assert.equal(movement(current(82), { ...window, left: 85 }, previous(82), now, 66),
		"       Reset/restart boundary since previous reading · no comparison");
	assert.equal(movement(current(82), window, previous(85, { updated: now + 1 }), now, 66),
		"       Previous reading is newer · no comparison");
	assert.equal(movement(current(82), window, previous(85, { minutes: 60 }), now, 66),
		"       Window duration changed since previous reading · no comparison");
	const fractional = current(82.4, now);
	assert.equal(movement(fractional, fractional.windows[0], previous(84.4), now, 66),
		"       Remaining -2 pts vs previous reading 84% (4m ago)");

	const noReset = { id: "codex", updated: now, windows: [{ minutes: 300, left: 88 }] };
	assert.equal(movement(noReset, noReset.windows[0], { left: 90, minutes: 300, updated: now - 60_000 }, now, 66),
		"       Remaining -2 pts vs previous reading 90% (1m ago)");
	assert.equal(movement({ ...noReset, windows: [{ minutes: 300, left: 92 }] }, { minutes: 300, left: 92 },
		{ left: 90, minutes: 300, updated: now - 60_000 }, now, 66),
		"       Reset/restart boundary since previous reading · no comparison");
});

function usageHost(getPools: () => readonly QuotaPool[], rows = 18) {
	let panel!: Component;
	const provider = { [capabilities]: { getUsage: () => getPools() } };
	const tui = { terminal: { rows }, requestRender() {} };
	const ctx = {
		mode: "tui", hasUI: true,
		model: { id: "gpt-6.3-astra", provider: "openai-codex", baseUrl: CODEX, api: "openai-codex-responses" },
		modelRegistry: {
			getRegisteredNativeProvider: () => provider,
			isUsingOAuth: () => true,
		},
		sessionManager: { getEntries: () => [] },
		ui: {
			custom(factory: (...params: unknown[]) => Component) {
				return new Promise<void>(done => { panel = factory(tui, theme, getKeybindings(), done); });
			},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, get panel() { return panel; } };
}

test("usage keeps the first reading bounded and does not advertise an empty trends view", async () => {
	const store = quotaStore(() => {});
	const host = usageHost(() => store.snapshot());
	const opened = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	assert.doesNotMatch(host.panel.render(66).map(stripTerminalSequences).join("\n"), /trends/);
	host.panel.handleInput!("q");
	await opened;
	store.begin("example")([{ id: "codex", updated: now,
		windows: Array.from({ length: 10 }, (_, n) => ({ minutes: n + 1, left: 80 })) }]);
	assert.equal(store.snapshot()[0].windows.length, 8);
});

test("opt-in /usage trends show within-window movement and keep the default compact, including narrow terminals", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const resetPrimary = now + 80_000;
	const resetWeekly = now + 600_000;
	const sample = (primaryUsed: number, weeklyUsed: number, at: number) => fromHeaders({
		"x-codex-primary-used-percent": String(primaryUsed),
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String(resetPrimary / 1000),
		"x-codex-secondary-used-percent": String(weeklyUsed),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(resetWeekly / 1000),
	}, at)[0];
	const first = store.begin("acct");
	first([sample(15, 36, now - 240_000)]);
	const second = store.begin("acct");
	second([sample(18, 36, now)]);
	const host = usageHost(() => store.snapshot());
	const report = showUsage(host.ctx, store);
	let lines = host.panel.render(66).map(stripTerminalSequences);
	let text = lines.join("\n");
	assert.match(text, /5h/);
	assert.match(text, /Resets in 1m/);
	assert.doesNotMatch(text, /previous reading|No change|Reset time/);
	assert.match(text, /t trends/);
	assert.match(lines[0], /OpenAI Codex/);

	host.panel.handleInput!("t");
	lines = host.panel.render(66).map(stripTerminalSequences);
	text = lines.join("\n");
	assert.match(lines[0], /OpenAI Codex · trends/);
	assert.match(text, /Remaining -3 pts vs previous reading 85% \(4m ago\)/);
	assert.match(text, /No change since previous reading \(4m ago\)/);

	const narrow = host.panel.render(30).map(stripTerminalSequences);
	assertFits(narrow, 30);
	assert.match(narrow.join("\n"), /-3 pts vs 85%/);
	assert.doesNotMatch(narrow.join("\n"), /Remaining -3 pts/);

	host.panel.handleInput!("t");
	lines = host.panel.render(66).map(stripTerminalSequences);
	assert.doesNotMatch(lines.join("\n"), /previous reading|No change/);
	host.panel.handleInput!("\x1b");
	await report;
});

test("/usage reports a missing reset countdown and first readings honestly instead of inventing them", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const sample = (used: number, at: number) => fromHeaders({
		"x-codex-primary-used-percent": String(used),
		"x-codex-primary-window-minutes": "300",
	}, at)[0];
	const first = store.begin("acct");
	first([sample(10, now - 60_000)]);
	const host = usageHost(() => store.snapshot());
	let report = showUsage(host.ctx, store);
	let lines = host.panel.render(66).map(stripTerminalSequences);
	assert.doesNotMatch(lines.join("\n"), /Resets in|Reset time/);
	host.panel.handleInput!("t");
	lines = host.panel.render(66).map(stripTerminalSequences);
	assert.match(lines.join("\n"), /Reset time not reported/);
	assert.match(lines.join("\n"), /No previous reading in this window/);
	host.panel.handleInput!("\x1b");
	await report;

	const second = store.begin("acct");
	second([sample(12, now)]);
	report = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	lines = host.panel.render(66).map(stripTerminalSequences);
	const text = lines.join("\n");
	assert.match(text, /Reset time not reported/);
	assert.match(text, /Remaining -2 pts vs previous reading 90% \(1m ago\)/);
	assert.doesNotMatch(text, /Resets in/);
	host.panel.handleInput!("\x1b");
	await report;
});

test("partial request windows compare by unique duration in the bound /usage snapshot", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const resetPrimary = now + 80_000;
	const resetWeekly = now + 600_000;
	const first = store.begin("acct");
	first([fromHeaders({
		"x-codex-primary-used-percent": "15",
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String(resetPrimary / 1000),
		"x-codex-secondary-used-percent": "36",
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(resetWeekly / 1000),
	}, now - 240_000)[0]]);
	const second = store.begin("acct");
	second([fromHeaders({
		"x-codex-secondary-used-percent": "40",
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(resetWeekly / 1000),
	}, now)[0]]);
	const host = usageHost(() => store.snapshot());
	const report = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	const text = host.panel.render(66).map(stripTerminalSequences).join("\n");
	assert.match(text, /7d/);
	assert.match(text, /Remaining -4 pts vs previous reading 64% \(4m ago\)/);
	assert.doesNotMatch(text, /5h/);
	host.panel.handleInput!("\x1b");
	await report;
});

test("changing login or clearing the store while /usage is open does not re-bind trends to live state", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const full = (primaryUsed: number, weeklyUsed: number, at: number) => fromHeaders({
		"x-codex-primary-used-percent": String(primaryUsed),
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String((now + 80_000) / 1000),
		"x-codex-secondary-used-percent": String(weeklyUsed),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String((now + 600_000) / 1000),
	}, at)[0];
	const first = store.begin("one");
	first([full(15, 36, now - 240_000)]);
	const second = store.begin("one");
	second([full(18, 36, now)]);
	const host = usageHost(() => store.snapshot());
	const report = showUsage(host.ctx, store);

	const other = store.begin("two");
	other([full(60, 70, now - 60_000)]);
	const otherLater = store.begin("two");
	otherLater([full(90, 90, now)]);
	host.panel.handleInput!("t");
	const text = host.panel.render(66).map(stripTerminalSequences).join("\n");
	assert.match(text, /82% left/);
	assert.match(text, /Remaining -3 pts vs previous reading 85% \(4m ago\)/);
	assert.doesNotMatch(text, /30% left|Remaining -30/);
	store.clear();
	host.panel.handleInput!("t");
	host.panel.handleInput!("t");
	const afterClear = host.panel.render(66).map(stripTerminalSequences).join("\n");
	assert.match(afterClear, /Remaining -3 pts vs previous reading 85% \(4m ago\)/);
	host.panel.handleInput!("\x1b");
	await report;
});

test("a stale displayed pool is never compared with another login's live prior reading", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const full = (primaryUsed: number, weeklyUsed: number, at: number) => fromHeaders({
		"x-codex-primary-used-percent": String(primaryUsed),
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String((now + 80_000) / 1000),
		"x-codex-secondary-used-percent": String(weeklyUsed),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String((now + 600_000) / 1000),
	}, at)[0];
	const oldFirst = store.begin("old");
	oldFirst([full(15, 36, now - 240_000)]);
	const oldSecond = store.begin("old");
	oldSecond([full(18, 36, now)]);
	const stalePools = store.snapshot();
	const nextFirst = store.begin("new");
	nextFirst([full(50, 60, now - 60_000)]);
	const nextSecond = store.begin("new");
	nextSecond([full(70, 80, now)]);
	const host = usageHost(() => stalePools);
	const report = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	const text = host.panel.render(66).map(stripTerminalSequences).join("\n");
	assert.match(text, /82% left/);
	assert.match(text, /No previous reading in this window/);
	assert.doesNotMatch(text, /Remaining|50%|30%/);
	host.panel.handleInput!("\x1b");
	await report;
});

test("/usage does not guess among duplicate or unknown duration windows", async t => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const store = quotaStore(() => {});
	const before = store.begin("acct");
	before([{ id: "codex", updated: now - 60_000, windows: [
		{ minutes: 300, left: 80, reset: now + 600_000 },
		{ minutes: 300, left: 70, reset: now + 700_000 },
	] }]);
	const after = store.begin("acct");
	after([{ id: "codex", updated: now, windows: [
		{ minutes: 300, left: 75, reset: now + 600_000 },
		{ minutes: 300, left: 65, reset: now + 700_000 },
	] }]);
	const host = usageHost(() => store.snapshot());
	let report = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	let lines = host.panel.render(66).map(stripTerminalSequences);
	assert.match(lines.join("\n"), /Window duration repeats · no comparison/);
	assert.doesNotMatch(lines.join("\n"), /Remaining/);
	const narrow = host.panel.render(30).map(stripTerminalSequences);
	assertFits(narrow, 30);
	assert.match(narrow.join("\n"), /Duplicate window/);
	host.panel.handleInput!("\x1b");
	await report;

	const unknownFirst = store.begin("acct");
	unknownFirst([{ id: "codex", updated: now - 60_000, windows: [{ left: 90 }] }]);
	const unknownSecond = store.begin("acct");
	unknownSecond([{ id: "codex", updated: now, windows: [{ left: 88 }] }]);
	report = showUsage(host.ctx, store);
	host.panel.handleInput!("t");
	lines = host.panel.render(66).map(stripTerminalSequences);
	assert.match(lines.join("\n"), /Window duration not reported · no comparison/);
	assert.doesNotMatch(lines.join("\n"), /Remaining/);
	host.panel.handleInput!("\x1b");
	await report;
});
