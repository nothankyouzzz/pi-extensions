import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type Provider } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import goal from "../src/index.ts";

async function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-goal-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
		PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "", PI_AGENT_ROLE: "",
	});
	const model: Model<Api> = {
		provider: "fixture", id: "fixture-model", name: "Fixture", api: "fixture" as Api,
		baseUrl: "https://fixture.invalid", reasoning: false, input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16000, maxTokens: 1000,
	};
	const requests: string[] = [];
	const replies = () => `reply ${requests.length}`;
	const streamSimple = (_model: Model<Api>, context: Parameters<Provider["streamSimple"]>[1]) => {
		requests.push(JSON.stringify(context));
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant", api: model.api, provider: model.provider, model: model.id,
			stopReason: "stop", timestamp: Date.now(), content: [{ type: "text", text: replies() }],
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		stream.push({ type: "start", partial: { ...message, content: [] } });
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	};
	const provider: Provider = {
		id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid",
		auth: { apiKey: { name: "fixture", async resolve() { return { auth: { apiKey: "local" } }; } } },
		getModels: () => [model],
		stream: streamSimple,
		streamSimple,
	};
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "cache.json"), allowModelNetwork: false,
	});
	t.after(() => runtime.dispose());
	runtime.registerNativeProvider(provider);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [pi => goal(pi)],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, model, modelRuntime: runtime, noTools: "all",
		settingsManager, sessionManager: SessionManager.inMemory(dir), resourceLoader,
	});
	t.after(() => session.dispose());
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const errors: string[] = [];
	let confirms = 0;
	await session.bindExtensions({
		mode: "tui",
		onError: error => errors.push(error.error),
		uiContext: {
			confirm: async () => { confirms++; return true; },
			notify: (text: string) => notices.push(text),
			setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
		} as unknown as ExtensionUIContext,
		commandContextActions: {
			waitForIdle: async () => {}, newSession: async () => ({ cancelled: true }),
			fork: async () => ({ cancelled: true }), navigateTree: async () => ({ cancelled: true }),
			switchSession: async () => ({ cancelled: true }), reload: async () => {},
		},
	});
	return { session, requests, statuses, notices, errors, confirms: () => confirms };
}

test("actual Pi runtime injects goal sections and runs the confirmed follow-up in event order", async (t) => {
	const f = await fixture(t);
	assert.equal(f.requests.length, 0);
	await f.session.prompt("/goal --continue ship feature");
	assert.equal(f.confirms(), 1);
	assert.equal(f.requests.length, 0, "the command must not start a model turn");
	assert.equal(f.statuses.get("statusline:goal"), "goal 0/2");

	await f.session.prompt("start working");
	assert.deepEqual(f.errors, []);
	assert.equal(f.requests.length, 2, "one user turn plus one bounded follow-up");
	assert.match(f.requests[0], /ship feature/);
	assert.match(f.requests[0], /goal_report/);
	assert.match(f.requests[0], /Do not request or assume new permissions/);
	assert.match(f.requests[1], /Continue the active user goal/);
	assert.match(f.requests[1], /ship feature/);
	assert.equal(f.statuses.get("statusline:goal"), "goal");
	assert.match(f.notices.at(-1) ?? "", /no new progress/);

	// A later user prompt does not restart auto mode.
	await f.session.prompt("redirect");
	assert.equal(f.requests.length, 3);
});

test("actual Pi runtime injects manual goal guidance without starting a follow-up", async (t) => {
	const f = await fixture(t);
	await f.session.prompt("/goal manual target \x1b[31mred\x1b[0m");
	assert.equal(f.requests.length, 0);
	assert.equal(f.statuses.get("statusline:goal"), "goal");
	await f.session.prompt("hello");
	assert.deepEqual(f.errors, []);
	assert.equal(f.requests.length, 1);
	assert.match(f.requests[0], /manual target red/);
	assert.match(f.requests[0], /goal_report/);
	assert.equal(f.statuses.get("statusline:goal"), "goal");
});
