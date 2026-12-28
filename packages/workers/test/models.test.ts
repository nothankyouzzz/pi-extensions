import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveModelId } from "../dist/models.js";
import { offerWorkerSettings, workerWorkspace, workerModel } from "../dist/launch.js";

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-worker-model-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const parent = { provider: "first", id: "large" };
	const small = { provider: "second", id: "small" };
	const ctx = {
		model: parent, thinkingLevel: "high", scopedModels: [],
		modelRegistry: { getAvailable: () => [parent, small, { provider: "other", id: "small" }] },
	} as unknown as ExtensionContext;
	return { ctx, small, home, write: (raw: string) => writeFileSync(join(home, "workers.json"), raw) };
}

test("launch choice: request, per-user budget, agent template, parent", t => {
	const { ctx, home, write } = fixture(t);
	assert.deepEqual(workerModel(ctx, home), { model: "first/large", thinking: "high" });
	assert.equal(workerModel(ctx, home, undefined, "other/small").model, "other/small");
	write('{"defaultModel":"second/small"}');
	assert.deepEqual(workerModel(ctx, home, undefined, "other/small"), { model: "second/small", thinking: undefined });
	assert.equal(workerModel(ctx, home, "inherit", "other/small").model, "first/large");
	assert.equal(workerModel(ctx, home, "other/small").model, "other/small");
	write('{"defaultModel":"inherit"}');
	assert.equal(workerModel(ctx, home, undefined, "other/small").model, "first/large");
	assert.throws(() => workerModel({ ...ctx, model: undefined }, home), /Select a model/);
});

test("respect session scope, provider identity and target thinking level", t => {
	const { ctx, home, small, write } = fixture(t);
	write('{"defaultModel":"small"}');
	assert.throws(() => workerModel(ctx, home), /ambiguous/);
	const scoped = { ...ctx, scopedModels: [{ model: small, thinkingLevel: "low" }] } as unknown as ExtensionContext;
	assert.deepEqual(workerModel(scoped, home), { model: "second/small", thinking: "low" });
	write('{"defaultModel":"other/small"}');
	assert.throws(() => workerModel(scoped, home), /not available/);
	assert.throws(() => resolveModelId(["third/second/small"], "second/small"), /not available/);
});

test("worker preferences retain independent workspace, template and effort defaults", t => {
	const { home, ctx } = fixture(t);
	const { pi, items } = provider();
	offerWorkerSettings(pi, () => home);
	const read = () => items().items(ctx as never);
	read()[2].apply("branch", ctx as never);
	assert.equal(workerWorkspace(home), "branch");
	assert.equal(workerModel(ctx, home, undefined, "second/small").model, "second/small");
	read()[1].apply("low", ctx as never);
	read()[0].apply("first/large", ctx as never);
	assert.deepEqual(workerModel(ctx, home), { model: "first/large", thinking: "low" });
	read()[0].apply("Template", ctx as never);
	assert.equal(workerWorkspace(home), "branch");
	assert.equal(workerModel(ctx, home, undefined, "second/small").model, "second/small");
	assert.throws(() => read()[2].apply("invalid", ctx as never));
});

function provider() {
	type Source = import("@nothankyouzzz/pi-contracts/settings").SettingsProvider;
	let source!: Source;
	const pi = { events: { on(_name: string, handler: (offer: (s: Source) => void) => void) {
		handler(s => { source = s; });
	} } } as unknown as ExtensionAPI;
	return { pi, items: () => source };
}

test("worker effort is independent of main effort, respects scope, and is read for every launch", t => {
	const { ctx, small, home, write } = fixture(t);
	write('{"defaultModel":"second/small","defaultThinkingLevel":"low"}');
	assert.deepEqual(workerModel(ctx, home), { model: "second/small", thinking: "low" });
	assert.deepEqual(workerModel(ctx, home, "inherit"), { model: "first/large", thinking: "high" });
	assert.equal(workerModel(ctx, home, "first/large").thinking, "low");
	const scoped = { ...ctx, scopedModels: [{ model: small, thinkingLevel: "max" }] } as unknown as ExtensionContext;
	assert.equal(workerModel(scoped, home).thinking, "max");
	write('{"defaultModel":"inherit","defaultThinkingLevel":"off"}');
	assert.deepEqual(workerModel(ctx, home), { model: "first/large", thinking: "off" });
	assert.equal(ctx.thinkingLevel, "high");
});

test("reject unknown effort settings before a worker can start", t => {
	const { ctx, home, write } = fixture(t);
	for (const level of ["ultra", "LOW", "", 0, true, null]) {
		write(JSON.stringify({ defaultModel: "second/small", defaultThinkingLevel: level }));
		assert.throws(() => workerModel(ctx, home), /workers\.json.*defaultThinkingLevel/);
	}
	write('{"defaultModel":"second/small","defaultThinkingLevell":"low"}');
	assert.throws(() => workerModel(ctx, home), /Unknown setting/);
});

test("invalid settings or missing model stop delegation rather than silently paying for the parent", t => {
	const { ctx, home, write } = fixture(t);
	for (const bad of ["{", "null", "[]", "{}", '{"model":"small"}', '{"defaultModel":" "}', '{"defaultModel":null}']) {
		write(bad);
		assert.throws(() => workerModel(ctx, home), /workers\.json/);
	}
	write('{"defaultModel":"missing/id"}');
	assert.throws(() => workerModel(ctx, home, undefined, "first/large"), /not available/);
	assert.equal(workerModel(ctx, home, "inherit").model, "first/large");
});
