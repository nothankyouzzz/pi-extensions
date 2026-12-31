import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { coordinator } from "../src/board.ts";
import { launch } from "../src/launch.ts";
import { fixture, launch as ordinary } from "./fixture.ts";

const input = { action: "add", name: "astra", brief: "Continue the migration.", session: "abc123" } as const;

test("only a single add can use session; it bypasses normal worker preferences", async t => {
	const agentDir = await mkdtemp(join(tmpdir(), "swarm-session-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	await writeFile(join(agentDir, "workers.json"), '{"defaultModel":"invalid/model","defaultWorkspace":"branch"}');
	const ctx = { cwd: "/caller", isProjectTrusted: () => true } as unknown as ExtensionContext;
	const config = await launch(ctx, ordinary.tools, input, agentDir);
	assert.equal(config.workspace, undefined);
	assert.deepEqual(config.tools, ordinary.tools);
	await launch(ctx, ordinary.tools, { ...input, model: "inherit" }, agentDir);
	for (const conflict of [{ n: 2 }, { tasks: ["a", "b"] }, { workspace: "share" as const }, { fork: true }, { context_ids: ["id"] }]) {
		await assert.rejects(launch(ctx, ordinary.tools, { ...input, ...conflict }, agentDir), /one worker/);
	}
	const { swarm } = fixture();
	await assert.rejects(swarm.manage({ action: "status", session: input.session }), /only available for add/);
	await assert.rejects(swarm.manage(input, { launch: config }), /available session host/);
	await assert.rejects(swarm.manage({ action: "add", brief: "Read", thinking: "high" }, { launch: ordinary }), /require a saved session/);
});

test("a named fork keeps the confirmed model and worker tools; only the coordinator sees its file", async () => {
	let removed = 0;
	const { swarm, opened, started, request, settle, sent } = fixture(true, async args => {
		assert.equal(args.label, "@astra");
		assert.equal(args.kind, "swarm");
		assert.equal(args.session, input.session);
		assert.equal(args.model, "local/astra");
		assert.equal(args.thinking, "high");
		assert.deepEqual(args.tools, ordinary.tools);
		return {
			cwd: "/original", model: "local/astra", thinking: "high", sourceId: "abc123-full",
			copy: { path: "/private/copy.jsonl", id: "copy" }, sessionDir: "/private", check() {}, async remove() { removed++; },
		};
	});
	const result = await swarm.manage({ ...input, model: "local/astra", thinking: "high" }, { launch: ordinary });
	assert.equal(removed, 0);
	assert.deepEqual(opened, [{ mode: "inherit", id: "astra" }]);
	const { config } = started[0];
	assert.equal(config.cwd, "/original");
	assert.equal(config.model, "local/astra");
	assert.equal(config.confirmedFork, true);
	assert.equal(config.thinking, "high");
	assert.equal(config.fork, undefined);
	assert.equal(config.privateSession?.path, "/private/copy.jsonl");
	assert.equal(config.sessionDir, "/private");
	assert.match(config.system, /forked history/);
	assert.deepEqual(config.tools, ordinary.tools);
	const worker = swarm.status("astra").workers[0];
	assert.equal(worker.session_file, "/astra.jsonl");
	assert.equal(worker.forked_from, "abc123-full");
	assert.deepEqual(result, { workers: [worker] });
	assert.doesNotMatch(JSON.stringify(await request("astra", "swarm", { action: "status" })), /session_file|forked_from/);
	await assert.rejects(request("astra", "swarm", input), /coordinator-only/);
	settle("astra");
	await assert.rejects(swarm.manage({ action: "model", model: "local/two", name: "astra" }), /confirmed model/);
	await swarm.post(coordinator, { message: "@astra please continue" });
	assert.equal(sent[0].id, "astra");
	assert.equal(started.length, 1);
	await swarm.dispose();
	assert.equal(removed, 0, "accepted copies stay on disk");
});

test("closing while consent is pending aborts the dialog and recovers even a late snapshot", async () => {
	let ready!: () => void, removed = 0;
	const entered = new Promise<void>(resolve => { ready = resolve; });
	const { swarm, started } = fixture(true, async (_, signal) => {
		ready();
		await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		return { cwd: "/original", model: "local/astra", thinking: "high", sourceId: "id", sessionDir: "/private",
			copy: { path: "/private/copy.jsonl", id: "copy" }, check: assert.fail, async remove() { removed++; } };
	});
	const pending = swarm.manage(input, { launch: ordinary });
	await entered;
	await swarm.manage({ action: "close" });
	assert.match(JSON.stringify(await pending), /cancelled/);
	assert.deepEqual(started, []);
	assert.deepEqual(swarm.status().workers, []);
	assert.equal(removed, 1);
});
