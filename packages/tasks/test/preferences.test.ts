import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agent } from "../../../test-utils/agent.ts";
import { discover } from "../../settings/src/index.ts";
import tasks from "../src/index.ts";

test("legacy archive is accepted without rewriting the profile or reviving manual batches", async t => {
	let pi!: ExtensionAPI;
	const h = await agent(t, [tasks, api => { pi = api; }]);
	const file = join(h.home, "tasks.json");
	const legacy = JSON.stringify({ view: "pending", archive: "Off" });
	writeFileSync(file, legacy);
	await h.session.reload();
	const ctx = h.session.extensionRunner.createCommandContext();
	const rows = discover(pi, ctx).filter(row => row.source === "tasks");
	assert.deepEqual(rows.map(row => [row.key, row.value]), [["view", "pending"]]);
	assert.equal(readFileSync(file, "utf8"), legacy);
	await h.call("task_write", { add: [{ name: "one", status: "completed" }] });
	assert.match((await h.call("task_list")).text, /No current tasks/);
	await rows[0].apply("blocked", ctx);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { view: "blocked", archive: "Off" });
	writeFileSync(file, '{"view":"all","unknown":true}');
	await h.session.reload();
	assert.ok(!discover(pi, h.session.extensionRunner.createCommandContext()).some(row => row.source === "tasks"));
});
