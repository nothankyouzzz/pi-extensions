import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionFactory, type ExtensionUIContext, type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import provider from "./fixture-provider.ts";

/** A real offline Pi session with a git checkout distinct from its profile and logs. */
export async function agent(t: TestContext, extensions: ExtensionFactory[], paths: string[] = []) {
	const home = mkdtempSync(join(tmpdir(), "pi-harness-test-"));
	const cwd = join(home, "project"), log = join(home, "events");
	mkdirSync(cwd);
	t.after(() => rmSync(home, { recursive: true, force: true }));
	t.mock.property(process, "env", { ...process.env, HOME: home, PI_CODING_AGENT_DIR: home, PI_TEST_LOG: log,
		PI_OFFLINE: "1", PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "", PI_TEAM_KIND: "host" });
	t.mock.method(globalThis, "fetch", async () => { throw new Error("offline test"); });
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: { HOME: home, PATH: process.env.PATH } });
	git("init", "-q");
	writeFileSync(join(cwd, "source.txt"), "first\n");
	git("add", ".");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
	const runtime = await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: null,
		modelsStorePath: join(home, "store.json"), allowModelNetwork: false });
	t.after(() => runtime.dispose());
	const results: ToolResultEvent[] = [], errors: string[] = [], notices: string[] = [];
	const probe = (pi: ExtensionAPI) => {
		pi.on("tool_result", event => { results.push(event); });
	};
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	settingsManager.setProjectTrusted(true);
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: home, settingsManager, noSkills: true, noContextFiles: true, additionalExtensionPaths: paths,
		extensionFactories: [provider, createCodemodeExtension(), ...extensions, probe],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const sm = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir: home, modelRuntime: runtime, settingsManager, sessionManager: sm, resourceLoader });
	t.after(() => session.dispose());
	const model = runtime.getModel("fixture", "one");
	assert.ok(model);
	await session.setModel(model);
	await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.error), uiContext: {
		setStatus() {}, notify(message: string) { notices.push(message); }, confirm: async () => false, getEditorText: () => "",
	} as unknown as ExtensionUIContext });
	const command = async (name: string, args: string) => {
		const runner = session.extensionRunner;
		const cmd = runner.getCommand(name);
		assert.ok(cmd, name);
		await cmd.handler(args, runner.createCommandContext());
	};
	async function call(name: string, args: object = {}) {
		results.length = 0;
		await session.prompt("test:" + JSON.stringify({ name, args }));
		assert.deepEqual(errors, []);
		const event = results.findLast(e => e.toolName === name);
		assert.ok(event, `No ${name} result`);
		const text = event.content.map(c => c.type === "text" ? c.text : "").join("\n");
		return { text, data: event.structuredContent, error: event.isError };
	}
	const latest = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).findLast(e => e.event === "model");
	const declared = () => latest().declared as string[];
	const scriptTools = () => latest().scriptTools as string | undefined;
	const codemode = () => session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
	return { session, sm, cwd, home, errors, notices, results, command, call, declared, scriptTools, codemode, script: (code: string) => call("codemode", { code }) };
}
