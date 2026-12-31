import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateCheck, evaluateChecks, type CheckRun } from "../src/extension.ts";

test("the verdict depends on the run and the current stamp, never earlier views", () => {
	const a = { revision: "head", digest: "a" }, b = { ...a, digest: "b" };
	const good = { state: "finished", before: a, after: a, exit: { status: "done", exitCode: 0 } } as const;
	for (const [run, verdict] of [
		[good, "passed"],
		[{ ...good, after: b }, "stale"],
		[{ ...good, after: undefined }, "unavailable"],
		[{ ...good, exit: { status: "done", exitCode: 1 } }, "failed"],
		[{ ...good, exit: { status: "timed_out", exitCode: null } }, "timed_out"],
		[{ ...good, exit: { status: "stopped", exitCode: null } }, "stopped"],
	] as [CheckRun, string][]) {
		const initial = evaluateChecks([{ run }], a);
		assert.equal(evaluateCheck(run, a), verdict);
		evaluateChecks([{ run }], b);
		evaluateChecks([{ run }], undefined);
		assert.deepEqual(evaluateChecks([{ run }], a), initial);
	}
	assert.equal(evaluateCheck(good, b), "stale");
	assert.equal(evaluateCheck(good), "unavailable");
	assert.equal(evaluateChecks([], a).passed, false);
});
