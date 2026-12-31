import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import type { Turn } from "../src/collector.ts";
import { failureCause, loadSavedInsights, openInsights, readMetricsFile, summarizeInsights } from "../src/insights.ts";
import metrics from "../src/index.ts";
import { legacy, saved } from "./fixtures.ts";

const approx = (actual: number | undefined, expected: number) => {
	assert.equal(typeof actual, "number");
	assert.ok(Math.abs(actual! - expected) < 1e-9, `${actual} != ${expected}`);
};

const success = (overrides: Partial<Turn> = {}): Turn => ({ ...legacy, ...overrides });
const failedHttp = (status: number, overrides: Partial<Turn> = {}): Turn => ({
	...legacy, stopReason: "error", httpStatus: status, ttftMs: undefined, totalMs: 10,
	outputTokens: 0, reasoningTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, ...overrides,
});

test("insights aggregate counts, output, usage, percentiles and failure patterns without double counting estimates", () => {
	const turns: Turn[] = [
		success(),
		success({ ttftMs: 400, totalMs: 2_000, outputTokens: 200, inputTokens: 20, cacheReadTokens: 10,
			cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.1, outputEstimated: true }),
		success({ provider: "two", model: "slow", ttftMs: 2_500, totalMs: 8_000, outputTokens: 50,
			inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0 }),
		failedHttp(429),
		failedHttp(500, { provider: "two", model: "slow", stopReason: "stop" }),
		failedHttp(0, { httpStatus: undefined, totalMs: 40 }),
	];
	const s = summarizeInsights(turns);
	assert.equal(s.count, 6);
	assert.equal(s.ok, 3);
	assert.equal(s.failed, 3);
	assert.equal(s.output, 350);
	assert.equal(s.reasoning, 78);
	assert.equal(s.input, 32);
	assert.equal(s.cacheRead, 44);
	assert.equal(s.cacheWrite, 56);
	assert.equal(s.cost, 0.4);
	assert.equal(s.estimated, 1);
	approx(s.cacheHit, 44 / 132 * 100);
	assert.deepEqual(s.ttft.values, [1_200, 400, 2_500]);
	assert.deepEqual(s.total.values, [3_200, 2_000, 8_000]);
	assert.equal(s.ttft.p50, 1_200);
	approx(s.ttft.p90, 2_240);
	approx(s.ttft.p95, 2_370);
	assert.equal(s.total.p50, 3_200);
	approx(s.total.p90, 7_040);
	approx(s.total.p95, 7_520);
	assert.deepEqual(s.failures, [
		{ cause: "HTTP 429 · rate limit", count: 1, share: 1 / 3, models: ["one/quick"] },
		{ cause: "HTTP 500 · server", count: 1, share: 1 / 3, models: ["two/slow"] },
		{ cause: "Provider error · no HTTP status", count: 1, share: 1 / 3, models: ["one/quick"] },
	]);
	const two = s.failures.find(f => f.cause === "HTTP 500 · server");
	assert.deepEqual(two?.models, ["two/slow"]);
	assert.equal(failureCause(success({ httpStatus: 401, stopReason: "stop" })), "HTTP 401 · auth");
	assert.equal(failureCause(success({ httpStatus: 400, stopReason: "stop" })), "HTTP 400 · client");
});

test("average output per successful request excludes failed partial output", async () => {
	const turns: Turn[] = [
		success({ outputTokens: 100, reasoningTokens: 0, costUsd: 0.1 }),
		success({ outputTokens: 100, reasoningTokens: 0, costUsd: 0.1 }),
		{ ...failedHttp(500), outputTokens: 50, reasoningTokens: 0 },
	];
	const s = summarizeInsights(turns);
	assert.equal(s.output, 250);
	assert.equal(s.okOutput, 200);
	const report = await openReport(turns);
	const text = stripTerminalSequences(report.render().join("\n"));
	assert.match(text, /250 tokens · 100 avg\/ok/);
});

test("empty, all-failed and missing-timing reports label unavailable samples instead of inventing values", async () => {
	const empty = await openReport([], { scope: "branch" });
	let text = stripTerminalSequences(empty.render().join("\n"));
	assert.match(text, /No recorded request history on this branch/);
	assert.match(text, /\/metrics persist on/);
	assert.match(text, /Nothing[\s\S]*was changed/);
	assert.match(text, /no transcript upload or model call/);

	const allFailed = await openReport([failedHttp(503), failedHttp(503, { timestamp: legacy.timestamp + 1 })]);
	text = stripTerminalSequences(allFailed.render().join("\n"));
	assert.match(text, /unavailable — no successful requests/);
	assert.match(text, /HTTP 503 · server +2 failures · 100\.0% of failures/);
	assert.doesNotMatch(text, /NaN|Infinity/);

	const missing = await openReport([success({ ttftMs: undefined, httpStatus: 200, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })]);
	text = stripTerminalSequences(missing.render().join("\n"));
	assert.match(text, /TTFT +unavailable — no successful request recorded a ttft timing/);
	assert.match(text, /Total +P50 3\.2s · P90 3\.2s · P95 3\.2s · n=1\/1 ok/);
	assert.match(text, /cache hit n\/a/);
});

async function openReport(turns: readonly Turn[], scope: { scope: "branch" | "saved"; sessions?: number; availableSessions?: number; truncated?: boolean } = { scope: "branch" }, rows = 24) {
	let component!: Component;
	const ctx = {
		ui: {
			custom(factory: (...args: unknown[]) => Component) {
				component = factory({ terminal: { rows }, requestRender() {} }, theme, getKeybindings(), () => {});
			},
		},
	} as unknown as ExtensionCommandContext;
	await openInsights(ctx, turns, scope);
	return { render(width = 104) { return component.render(width); } };
}

function sessionFile(cwd: string, id: string, lines: unknown[]): string {
	return [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2024-01-01T00:00:00.000Z", cwd }),
		...lines.map(line => JSON.stringify(line)),
	].join("\n") + "\n";
}

function harness(t: TestContext, options: { branch?: unknown[]; mode?: "tui" | "print"; cwd?: string; sessionDir?: string } = {}) {
	const dir = mkdtempSync(fileURLToPath(new URL("insights-", import.meta.url)));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir,
		PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionDir = options.sessionDir ?? join(dir, "sessions");
	const cwd = options.cwd ?? join(dir, "project");
	const branch = options.branch ?? [];
	const commands = new Map<string, RegisteredCommand>();
	const notices: string[] = [];
	const appended: unknown[] = [];
	let component: Component | undefined;
	const ctx = {
		ui: {
			theme, notify(text: string) { notices.push(text); },
			custom(factory: (...args: unknown[]) => Component) {
				component = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, getKeybindings(), () => {});
			},
		},
		mode: options.mode ?? "tui", hasUI: true, cwd,
		sessionManager: { getBranch: () => branch, getCwd: () => cwd, getSessionDir: () => sessionDir },
		model: { provider: "one", id: "quick" }, thinkingLevel: "high",
	};
	metrics({
		on() {},
		registerCommand(name: string, command: RegisteredCommand) { commands.set(name, command); },
		appendEntry(type: string, data: unknown) { appended.push({ type, data }); },
	} as unknown as ExtensionAPI);
	return {
		dir, cwd, sessionDir, branch, notices, appended, commands, ctx,
		hasPanel: () => !!component,
		async command(args: string) {
			component = undefined;
			await commands.get("insights")!.handler(args, ctx as unknown as ExtensionCommandContext);
		},
		render(width = 104) { assert.ok(component, "expected insights report to open"); return component!.render(width); },
		key(data: string) { assert.ok(component, "expected insights report to open"); component!.handleInput!(data); },
	};
}

test("active-branch /insights is read-only, bounded to History and keeps untrusted labels plain", async t => {
	const h = harness(t, {
		branch: [
			saved(success({ model: "\x1b[31mevil\x1b[39m" })),
			saved(failedHttp(429, { timestamp: legacy.timestamp + 1_000 })),
		],
	});
	await h.command("");
	let text = h.render(104).join("\n");
	assert.match(text, /Insights · Active branch · 2 turns/);
	assert.match(text, /2 total · 1 ok · 1 failed/);
	assert.match(text, /100 tokens \(78 reasoning included\)/);
	assert.match(text, /cache read/);
	assert.match(text, /HTTP 429 · rate limit/);
	assert.doesNotMatch(text, /\x1b\[31m/);
	h.key("\x1b[6~");
	text = h.render(104).join("\n");
	assert.match(text, /Active branch · recorded metric entries only/);
	assert.match(text, /no transcript upload or model call/);
	assert.equal(h.appended.length, 0);
	assert.equal(h.branch.length, 2);
	assert.equal(existsSync(join(h.dir, "metrics.json")), false);
	for (const width of [0, 1, 3, 8, 12, 23, 48, 62, 74, 100, 118]) {
		await h.command("");
		assertFits(h.render(width), width, 22);
	}
	await h.command("unexpected");
	assert.equal(h.notices.at(-1), "Usage: /insights [saved]");
	assert.deepEqual(h.commands.get("insights")!.getArgumentCompletions!("s"), [{ value: "saved", label: "saved" }]);
	assert.equal(h.commands.get("insights")!.getArgumentCompletions!("saved"), null);
});

test("non-TUI and workers never open /insights or change data", async t => {
	const h = harness(t, { branch: [saved()], mode: "print" });
	await h.command("");
	assert.equal(h.notices.at(-1), "/insights requires the interactive TUI.");
	assert.equal(h.appended.length, 0);
	await h.command("saved");
	assert.equal(h.notices.at(-1), "/insights requires the interactive TUI.");
	await h.command("bad-arg");
	assert.equal(h.notices.at(-1), "/insights requires the interactive TUI.");
});

test("/insights saved never opens a report for the previous project", async t => {
	const h = harness(t);
	const pending = h.command("saved");
	h.ctx.cwd = join(h.dir, "another-project");
	await pending;
	assert.equal(h.hasPanel(), false);
});

test("/insights saved is explicit opt-in, excludes other projects and never exposes transcripts or writes", async t => {
	const root = mkdtempSync(fileURLToPath(new URL("insights-saved-", import.meta.url)));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "project");
	const other = join(root, "other");
	const sessions = join(root, "sessions");
	mkdirSync(sessions, { recursive: true });
	const h = harness(t, { cwd: project, sessionDir: sessions });
	const metric = saved(success()).data;
	const projectFile = join(sessions, "project-a.jsonl");
	const duplicateFile = join(sessions, "project-b.jsonl");
	const otherFile = join(sessions, "other-c.jsonl");
	const privateLine = {
		type: "message", id: "u1", parentId: "m1", timestamp: "2024-01-01T00:00:02.000Z",
		message: { role: "user", content: "SECRET PROMPT never shown", timestamp: 1 },
	};
	writeFileSync(projectFile, sessionFile(project, "a", [
		{ type: "custom", id: "m1", parentId: null, timestamp: "", customType: "model-metrics-turn", data: metric },
		privateLine,
		{ type: "custom", id: "x1", parentId: "m1", timestamp: "", customType: "other-extension", data: "PRIVATE OTHER DATA" },
		"{broken json",
	]));
	writeFileSync(duplicateFile, sessionFile(project, "b", [
		{ type: "custom", id: "m1", parentId: null, timestamp: "", customType: "model-metrics-turn", data: metric },
		{ type: "custom", id: "m2", parentId: "m1", timestamp: "", customType: "model-metrics-turn",
			data: failedHttp(500, { provider: "two", model: "slow", timestamp: legacy.timestamp + 1 }) },
	]));
	writeFileSync(otherFile, sessionFile(other, "c", [
		{ type: "custom", id: "m1", parentId: null, timestamp: "", customType: "model-metrics-turn",
			data: success({ model: "other-project-model" }) },
	]));
	const before = [projectFile, duplicateFile, otherFile].map(path => readFileSync(path, "utf8"));
	await h.command("saved");
	let text = h.render(104).join("\n");
	assert.match(text, /Insights · Saved project sessions · 2 turns/);
	assert.match(text, /2 total · 1 ok · 1 failed/);
	assert.match(text, /HTTP 500 · server/);
	h.key("\x1b[6~");
	text = h.render(104).join("\n");
	assert.match(text, /two\/slow/);
	assert.match(text, /Read-only saved sessions · 2 scanned · metric entries only/);
	assert.doesNotMatch(text, /other-project-model|SECRET|PRIVATE/);
	assert.deepEqual([projectFile, duplicateFile, otherFile].map(path => readFileSync(path, "utf8")), before);
	assert.equal(h.appended.length, 0);
	assert.equal(existsSync(join(h.dir, "metrics.json")), false);
});

test("saved metric reading is bounded and collapses copied fork entries", async () => {
	const dir = mkdtempSync(fileURLToPath(new URL("insights-read-", import.meta.url)));
	try {
		const one = join(dir, "one.jsonl");
		const two = join(dir, "two.jsonl");
		const turn = (i: number) => ({ type: "custom", id: "m" + i, parentId: null, timestamp: "",
			customType: "model-metrics-turn", data: success({ timestamp: i, totalMs: 1 + i }) });
		const message = { type: "message", id: "u", parentId: null, timestamp: "",
			message: { role: "user", content: "SECRET", timestamp: 1 } };
		writeFileSync(one, [turn(1), message, turn(2), turn(3), turn(4)].map(x => JSON.stringify(x)).join("\n"));
		writeFileSync(two, [turn(4), turn(5)].map(x => JSON.stringify(x)).join("\n"));
		assert.deepEqual(await readMetricsFile(one, 2), { turns: [turn(3).data, turn(4).data], more: true });
		const loaded = await loadSavedInsights([one, two], 2);
		assert.equal(loaded.truncated, true);
		assert.equal(loaded.sessions, 2);
		assert.equal(loaded.available, 2);
		assert.ok(loaded.turns.length <= 2);
		const deduped = await loadSavedInsights([one, two], 10);
		assert.equal(deduped.truncated, false);
		assert.deepEqual(deduped.turns.map(t => t.timestamp), [1, 2, 3, 4, 5]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
