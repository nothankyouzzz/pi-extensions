import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestMetrics } from "../src/collector.ts";
import { finalStatus, liveStatus, smoothRates } from "../src/format.ts";
import { History } from "../src/history.ts";
import { summarize } from "../src/dashboard.ts";
import { legacy, message, saved } from "./fixtures.ts";

const partial = { partial: message, contentIndex: 0 };

test("headers, first reasoning, first tool, and completion have separate timing boundaries", () => {
	const stream = new RequestMetrics({ provider: "alias", model: "virtual" }, "high", 100);
	stream.headers(429, 200);
	stream.headers(200, 400);
	stream.update({ ...partial, type: "text_delta", delta: "" }, 600);
	stream.update({ ...partial, type: "thinking_delta", delta: "中".repeat(60) }, 1_300);
	stream.update({ ...partial, type: "toolcall_start" }, 2_000);
	stream.update({ ...partial, type: "toolcall_delta", delta: "x".repeat(20) }, 2_100);
	stream.update({ ...partial, type: "text_delta", delta: "after" }, 2_200);
	const result = stream.finish(message, 1, 3_300);
	assert.deepEqual(JSON.parse(JSON.stringify(result)), { ...legacy, timestamp: result.timestamp, estimatedUnits: 51.5 });
	assert.deepEqual(finalStatus(result), { ttft: "ttft 1.2s", tps: "50.0 t/s" });
	assert.deepEqual(stream.identity, { provider: "one", model: "quick" });
});

test("streaming includes calibrated thinking, text and a bounded instant window", () => {
	const stream = new RequestMetrics(legacy, "low", 0);
	assert.deepEqual(liveStatus(stream.progress(2, 100)), { ttft: "prefill 100ms…", tone: "muted" });
	assert.equal(liveStatus({ elapsedMs: 16_000 }).tone, "warning");
	stream.update({ ...partial, type: "thinking_delta", delta: "abcd" }, 200);
	assert.deepEqual(liveStatus(stream.progress(2, 300)), { ttft: "ttft 200ms", tps: "~2 tok" });
	stream.update({ ...partial, type: "text_delta", delta: "中文测试" }, 700);
	assert.equal(liveStatus(stream.progress(2, 900)).tps, "~11.5 t/s");
	assert.equal(liveStatus(stream.progress(2, 1_200)).tps, "~8.1 t/s (8.1)");
	assert.equal(liveStatus(stream.progress(2, 2_300)).tps, "~3.8 t/s (3.0)");
	assert.equal(liveStatus(stream.progress(2, 3_200)).tps, "~2.7 t/s");
	const result = stream.finish({ ...message, usage: { ...message.usage, output: 0 } }, 2, 4_200);
	assert.equal(result.ttfaMs, 700);
	assert.equal(result.outputTokens, 8);
	assert.equal(finalStatus(result).tps, "~2.0 t/s");
});

test("prefill keeps a stable decimal width as it counts seconds", () => {
	for (const [elapsedMs, text] of [[1000, "1.00s"], [1100, "1.10s"], [1120, "1.12s"], [16000, "16.00s"]] as const) {
		assert.equal(liveStatus({ elapsedMs }).ttft, "prefill " + text + "…");
	}
});

test("display smoothing depends on elapsed time, not how many frames were rendered", () => {
	const first = { elapsedMs: 2000, ttftMs: 700, average: 20, instant: 10 };
	const sample = { elapsedMs: 2120, ttftMs: 700, average: 60, instant: 50 };
	const atOnce = smoothRates(sample, first);
	const mid = smoothRates({ ...sample, elapsedMs: 2060 }, first);
	const twice = smoothRates(sample, mid);
	assert.ok(atOnce.average! > 20 && atOnce.average! < 60);
	assert.ok(atOnce.instant! > 10 && atOnce.instant! < 50);
	assert.ok(Math.abs(atOnce.average! - twice.average!) < 1e-10);
	assert.ok(Math.abs(atOnce.instant! - twice.instant!) < 1e-10);
	assert.equal(atOnce.ttftMs, 700);
	assert.equal(smoothRates({ ...sample, instant: undefined }, mid).instant, undefined);
	assert.equal(sample.average, 60);
});

test("tool-only output counts as an answer; short decodes fall back to E2E; errors hide speed", () => {
	const stream = new RequestMetrics(legacy, "off", 0);
	stream.update({ ...partial, type: "toolcall_start" }, 950);
	const result = stream.finish(message, 1, 1_000);
	assert.equal(result.ttfaMs, result.ttftMs);
	assert.equal(result.decodeTps, 0);
	assert.equal(finalStatus(result).tps, "100 t/s");
	assert.deepEqual(finalStatus({ ...result, httpStatus: 500 }), { ttft: "err 500 · 1s", tone: "error" });
	assert.deepEqual(finalStatus({ ...result, stopReason: "error" }), { ttft: "err · 1s", tone: "error" });
	const plain = new RequestMetrics(legacy, "off", 0).finish(message, 1, 1_000);
	assert.equal(plain.ttftMs, undefined);
	assert.equal(plain.decodeTps, 100);
});

test("calibration is bounded, smoothed per provider/model, and not trained on estimates", () => {
	const history = new History();
	history.add(legacy);
	assert.equal(history.scale(legacy), 2);
	const other = { ...legacy, provider: "two", outputTokens: 50 };
	assert.equal(history.scale(other), 1);
	history.add(other);
	history.add({ ...legacy, outputTokens: 50 });
	for (const outputTokens of [10, 200]) history.add({ ...legacy, outputTokens });
	history.add({ ...legacy, outputTokens: 160, outputEstimated: true });
	assert.equal(history.scale(legacy), 1.7);
	assert.equal(history.scale(other), 1);
	history.clear();
	assert.equal(history.scale(legacy), 1);
});

test("legacy and memory-only records follow the branch, skip invalid entries and cap at 200", () => {
	const history = new History();
	history.remember("assistant", { ...legacy, model: "memory" });
	history.restore([
		saved(), saved({ ...legacy, ttftMs: "bad" }), saved({ model: "malformed" }), saved(null),
		{ ...saved(), customType: "another-extension" },
		{ type: "message", id: "assistant", parentId: null, timestamp: "", message },
	]);
	assert.deepEqual(history.turns.map(t => t.model), ["quick", "memory"]);
	assert.equal(history.scale(legacy), 2);
	history.restore([]);
	assert.equal(history.scale(legacy), 1);
	assert.equal(history.turns.length, 0);
	history.restore(Array.from({ length: 205 }, (_, i) => saved({ ...legacy, timestamp: i })));
	assert.equal(history.turns.length, 200);
	assert.equal(history.turns[0].timestamp, 5);
	history.add(legacy);
	assert.equal(history.turns.length, 200);
	assert.equal(history.turns[0].timestamp, 6);
});

test("summary excludes errors and keeps even ambiguous provider/model pairs separate", () => {
	const summary = summarize([
		legacy, { ...legacy, decodeTps: 70, ttftMs: 400 }, { ...legacy, decodeTps: 150, ttftMs: undefined },
		{ ...legacy, httpStatus: 429 }, { ...legacy, stopReason: "error" },
		{ ...legacy, provider: "two" }, { ...legacy, provider: "one/a" }, { ...legacy, model: "a/quick" },
	]);
	assert.equal(summary.length, 4);
	assert.deepEqual(summary[0], {
		provider: "one", model: "quick", count: 3, ttft: 800, decode: 70, average: 90, e2e: 31.25, output: 300,
	});
});
