import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import provider from "../../../test-utils/fixture-provider.ts";
import context from "../src/index.ts";

test("real Pi settles before manual compaction; the next request receives exactly one handoff", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-compact-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir, PI_TEST_LOG: join(dir, "events"), PI_OFFLINE: "1",
		PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "", PI_TEAM_KIND: "host",
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("offline test"); });
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "store.json"), allowModelNetwork: false,
	});
	t.after(() => runtime.dispose());
	const errors: string[] = [], order: string[] = [], notices: string[] = [];
	const probe = (pi: ExtensionAPI) => {
		pi.on("context", event => {
			for (const message of event.messages) {
				if (message.role === "custom" && message.customType === "pi-context:notice") notices.push(String(message.content));
			}
		});
		pi.on("agent_settled", e => { order.push(e.aborted ? "aborted" : "settled"); });
		pi.on("session_before_compact", event => {
			order.push(event.reason + (event.customInstructions ? "-focus" : ""));
			return { compaction: {
				summary: "Offline summary", firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			} };
		});
		pi.on("session_compact", () => { order.push("compacted"); });
	};
	const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 24 }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true,
		extensionFactories: [provider, context, probe],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(dir);
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, modelRuntime: runtime, settingsManager, sessionManager, resourceLoader,
	});
	t.after(() => session.dispose());
	const model = runtime.getModel("fixture", "one");
	assert.ok(model);
	await session.setModel(model);
	let confirmations = 0;
	await session.bindExtensions({
		mode: "tui", onError: error => errors.push(error.error),
		uiContext: {
			notify(message: string, level: string) { if (level !== "info") errors.push(message); },
			confirm: async () => { confirmations++; return true; },
		} as unknown as ExtensionUIContext,
	});
	await session.prompt("Start " + "sample ".repeat(200));
	await session.prompt("test:" + JSON.stringify({
		name: "context_checkpoint", args: { action: "save", objective: "Check continuity", next: "Verify selected files" },
	}));
	await session.prompt('test:{"name":"context_compact","args":{}}');
	for (let n = 0; n < 50 && !order.includes("compacted"); n++) await tick();
	assert.deepEqual(errors, []);
	assert.equal(confirmations, 1);
	assert.deepEqual(order, ["settled", "settled", "settled", "manual", "compacted"]);
	assert.equal(sessionManager.getBranch().filter(e => e.type === "compaction").length, 1);
	await session.prompt("Resume");
	await session.prompt("Next");
	assert.deepEqual(errors, []);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /Verify selected files/);
	assert.ok(!sessionManager.getBranch().some(e => e.type === "custom_message" && e.customType === "pi-context:notice"));
	assert.equal(order.length, 7, "no extra follow-up");
});
