import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import doctor from "../src/index.ts";

test("Pi reload: a broken plugin drops its command and tool; restoring it clears the warning", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-doctor-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", {
		...process.env, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
		PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	mkdirSync(join(dir, "extensions"));
	const file = join(dir, "extensions", "sample.ts");
	const valid = `import { Type } from "typebox";
		export default function(pi) {
			pi.registerCommand("sample", { description: "fixture", handler: async () => {} });
			pi.on("session_start", () => pi.registerTool({
				name: "sample_tool", label: "fixture", description: "fixture", parameters: Type.Object({}),
				execute: async () => { throw Error("not for execution"); }
			}));
		}`;
	writeFileSync(file, valid);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "cache.json"), allowModelNetwork: false,
	});
	t.after(() => modelRuntime.dispose());
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true,
		noThemes: true, noPromptTemplates: true, extensionFactories: [doctor],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(dir);
	const { session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime, settingsManager, sessionManager, resourceLoader });
	t.after(() => session.dispose());
	const warnings: string[] = [];
	await session.bindExtensions({
		mode: "tui", uiContext: { notify(text: string, type?: string) {
			if (type === "warning") warnings.push(text);
		} } as ExtensionUIContext,
	});
	const count = sessionManager.getEntries().length;
	await session.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	assert.ok(session.getActiveToolNames().includes("sample_tool"));
	assert.deepEqual(warnings, []);
	writeFileSync(file, 'throw new Error("private diagnostic detail");');
	await session.reload();
	assert.equal(resourceLoader.getExtensions().errors.length, 1);
	assert.ok(!session.getActiveToolNames().includes("sample_tool"));
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /\/sample.*sample_tool/);
	assert.doesNotMatch(warnings[0], /private diagnostic detail/);
	writeFileSync(file, valid);
	await session.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	assert.ok(session.getActiveToolNames().includes("sample_tool"));
	assert.equal(warnings.length, 1);
	assert.equal(sessionManager.getEntries().length, count);
});
