import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import type { Turn } from "../src/collector.ts";
import { openDashboard, summarize, summarizeReliability } from "../src/dashboard.ts";
import { History } from "../src/history.ts";
import { legacy, saved } from "./fixtures.ts";

async function dashboard(turns: readonly Turn[], terminalRows = 24) {
	const history = new History();
	history.restore(turns.map(turn => saved(turn)));
	let component!: Component;
	const ctx = {
		ui: {
			custom(factory: (...args: unknown[]) => Component) {
				component = factory(
					{ terminal: { rows: terminalRows }, requestRender() {} },
					theme,
					getKeybindings(),
					() => {},
				);
			},
		},
	} as unknown as ExtensionCommandContext;
	await openDashboard(ctx, history, { enabled: true, persist: false }, () => {});
	return {
		history,
		render(width = 114) { return component.render(width); },
		key(data: string) { component.handleInput!(data); },
	};
}

test("summary order follows first success; reliability includes earlier failures and missing latency", () => {
	const turns: Turn[] = [
		{ ...legacy, model: "retry", stopReason: "error" },
		{ ...legacy, model: "fast", ttftMs: 200 },
		{ ...legacy, model: "retry", ttftMs: undefined },
		{ ...legacy, model: "fast", ttftMs: 100 },
	];
	const summary = summarize(turns);
	const reliability = summarizeReliability(turns);
	assert.deepEqual(summary.map(row => [row.model, row.ttft]), [["fast", 150], ["retry", 0]]);
	assert.deepEqual(reliability.map(row => [row.model, row.ttftP50]), [["retry", undefined], ["fast", 150]]);
	assert.equal(reliability[0].errorRate, 0.5);
});

test("reliability groups each provider/model pair with samples, failures, error rate and P50/P95 latency", () => {
	const turns: Turn[] = [
		{ ...legacy, provider: "one", model: "same", ttftMs: 100, totalMs: 1_000 },
		{ ...legacy, provider: "one", model: "same", ttftMs: 300, totalMs: 3_000 },
		{ ...legacy, provider: "one", model: "same", ttftMs: 500, totalMs: 5_000 },
		{ ...legacy, provider: "one", model: "same", stopReason: "error", httpStatus: 500, ttftMs: undefined, totalMs: 20 },
		{ ...legacy, provider: "two", model: "same", ttftMs: 200, totalMs: 2_000 },
		{ ...legacy, provider: "two", model: "same", stopReason: "stop", httpStatus: 429, ttftMs: undefined, totalMs: 10 },
	];
	assert.deepEqual(summarizeReliability(turns), [
		{
			provider: "one", model: "same", samples: 4, failed: 1, errorRate: 0.25,
			ttftP50: 300, ttftP95: 480, totalP50: 3_000, totalP95: 4_800,
		},
		{
			provider: "two", model: "same", samples: 2, failed: 1, errorRate: 0.5,
			ttftP50: 200, ttftP95: 200, totalP50: 2_000, totalP95: 2_000,
		},
	]);
});

test("reliability view shows all-failed models clearly and survives narrow widths", async () => {
	const turns: Turn[] = [
		{ ...legacy, provider: "down", model: "offline", stopReason: "error", httpStatus: 503, ttftMs: undefined, totalMs: 120 },
		{ ...legacy, provider: "down", model: "offline", stopReason: "error", httpStatus: 500, ttftMs: undefined, totalMs: 80 },
	];
	assert.deepEqual(summarizeReliability(turns), [{
		provider: "down", model: "offline", samples: 2, failed: 2, errorRate: 1,
		ttftP50: undefined, ttftP95: undefined, totalP50: undefined, totalP95: undefined,
	}]);
	const h = await dashboard(turns);
	assert.match(h.render().join("\n"), /No successful requests/);
	h.key("r");
	const top = h.render().join("\n");
	const summary = top.split("Recent Requests")[0];
	assert.match(summary, /Model Reliability/);
	assert.match(summary, /Samples +Failed\/Total +Error +TTFT P50\/P95 +Total P50\/P95/);
	assert.match(summary, /down\/offline +2 +2\/2 +100\.0% +-\/- +-\/-/);
	assert.doesNotMatch(top, /NaN/);
	for (const width of [0, 1, 3, 8, 12, 23, 48, 62, 74, 80, 100, 118]) {
		assertFits(h.render(width), width, 22);
	}
	h.key("r");
	assert.match(h.render().join("\n"), /No successful requests/);
});

test("reliability keeps the same model separate by provider and toggles without changing data", async () => {
	const turns: Turn[] = [
		{ ...legacy, provider: "one", model: "same" },
		{ ...legacy, provider: "one", model: "same", ttftMs: 400, totalMs: 2_000 },
		{ ...legacy, provider: "one", model: "same", stopReason: "error", ttftMs: undefined },
		{ ...legacy, provider: "one", model: "same" },
		{ ...legacy, provider: "two", model: "same" },
		{ ...legacy, provider: "two", model: "same", httpStatus: 500, ttftMs: undefined },
	];
	const h = await dashboard(turns);
	const initial = h.render().join("\n");
	assert.match(initial, /Per-Model Summary/);
	assert.doesNotMatch(initial, /Model Reliability/);
	h.key("r");
	const comparison = h.render().join("\n");
	const summary = comparison.split("Recent Requests")[0];
	assert.match(summary, /Model Reliability/);
	const lines = summary.split("\n");
	const start = lines.findIndex(line => line.includes("Failed/Total"));
	assert.ok(start >= 0);
	const table = lines.slice(start + 1);
	const one = table.find(line => line.includes("one/same"));
	const two = table.find(line => line.includes("two/same"));
	assert.ok(one && two);
	assert.match(one, /4\s+1\/4\s+25\.0%/);
	assert.match(two, /2\s+1\/2\s+50\.0%/);
	assert.notEqual(one, two);
	assert.equal(h.history.turns.length, turns.length);
	h.key("r");
	assert.equal(stripTerminalSequences(h.render().join("\n")), stripTerminalSequences(initial));
});

test("details survive toggling the reliability view", async () => {
	const h = await dashboard([legacy]);
	h.key("r");
	h.key("d");
	let text = h.render().join("\n");
	assert.match(text, /Model Reliability/);
	assert.match(text, /Cache read 34 \/ write 56/);
	assert.match(text, /Cost \$0\.3000/);
	h.key("r");
	text = h.render().join("\n");
	assert.match(text, /Per-Model Summary/);
	assert.doesNotMatch(text, /Model Reliability/);
	assert.match(text, /Cache read 34 \/ write 56/);
	h.key("d");
	assert.doesNotMatch(h.render().join("\n"), /Cache read 34/);
});

test("reliability paging keeps pinned headings and returns to the top", async () => {
	const turns = Array.from({ length: 40 }, (_, i): Turn => ({
		...legacy,
		timestamp: legacy.timestamp + i * 1_000,
		httpStatus: i % 4 === 0 ? 500 : 200,
		stopReason: i % 4 === 0 ? "error" : "stop",
		ttftMs: i % 4 === 0 ? undefined : 500 + i,
		totalMs: 1_000 + i * 100,
	}));
	const h = await dashboard(turns, 24);
	h.key("r");
	const top = h.render().join("\n");
	assert.match(top, /Model Reliability/);
	h.key("\x1b[6~");
	const paged = h.render(114);
	assert.notEqual(paged.join("\n"), top);
	assert.match(paged[1], /Time +Model +Effort/);
	h.key("\x1b[5~");
	assert.equal(h.render().join("\n"), top);
});
