import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { watchActivity } from "@nothankyouzzz/pi-contracts/activity";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import provider from "../../../test-utils/fixture-provider.ts";
import jobs from "../src/index.ts";

test("Pi appends one asynchronous result after the tool result and before the next request", { timeout: 10000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-jobs-"));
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
	const errors: string[] = [], requests: string[][] = [];
	let finish!: () => void;
	const finished = new Promise<void>(resolve => { finish = resolve; });
	const probe = (pi: ExtensionAPI) => {
		watchActivity(pi, event => {
			if (event.source === "jobs" && event.state === "done") finish();
		});
		// Hold this boundary until the real child process has closed, so no
		// assumptions about machine speed are needed.
		pi.on("tool_result", async event => {
			if (event.toolName === "job_start" && !event.isError) await finished;
		});
		pi.on("context", event => {
			requests.push(event.messages.map(m => m.role === "custom" ? m.customType : m.role));
		});
	};
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	settingsManager.setProjectTrusted(true);
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true,
		extensionFactories: [provider, jobs, probe],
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
	await session.bindExtensions({
		mode: "tui", onError: error => errors.push(error.error),
		uiContext: { setStatus() {}, notify() {} } as unknown as ExtensionUIContext,
	});
	await session.prompt("test:" + JSON.stringify({ name: "job_start", args: { command: "printf live-result" } }));
	assert.deepEqual(errors, []);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1].slice(-2), ["toolResult", "job-results"]);
	await session.prompt("Resume");
	assert.deepEqual(requests[2].filter(e => e === "job-results"), ["job-results"]);
	const entries = sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "job-results");
	assert.equal(entries.length, 1);
	assert.match(JSON.stringify(entries), /live-result/);
});
