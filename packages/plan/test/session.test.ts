import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import {
	createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager, TUI_KEYBINDINGS, type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { theme } from "../../../test-utils/tui.ts";
import plan from "../src/index.ts";
import history from "../../history/src/index.ts";
import workspace from "../../workspace-tools/src/index.ts";
import doctor from "../../doctor/src/index.ts";
import type { ReviewScreen } from "../src/review.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));
const left = "\x1b[D", enter = "\r";

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("");
}

function lastToolResult(messages: readonly any[]) {
	const result = messages.findLast((message: any) => message.role === "toolResult");
	return result ? { text: textOf(result.content), isError: result.isError === true } : undefined;
}

async function fixture(t: TestContext, scripts?: { mode: "on" | "only"; planFirst: boolean }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-plan-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.property(process, "env", {
		...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
		PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("no network in plan tests"); });

	const requests: Message[][] = [];
	const offered: string[][] = [];
	const offeredDeclarations: any[][] = [];
	const errors: string[] = [];
	const statuses = new Map<string, string | undefined>();
	let screen: ReviewScreen | undefined;
	let reviewPrompts = 0;
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	const terminal = { rows: 24, columns: 80 };
	const tui = { terminal, requestRender() {} } as unknown as TUI;
	let callId = 0;

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "store.json"), allowModelNetwork: false,
	});
	t.after(() => runtime.dispose());
	runtime.registerProvider("fixture", {
		name: "Fixture",
		baseUrl: "https://fixture.invalid",
		api: "offline-fixture" as any,
		apiKey: "test-only",
		models: [{
			id: "one", name: "Fixture One", reasoning: false, input: ["text"],
			contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}],
		streamSimple(model: any, context: any) {
			requests.push(structuredClone(context.messages));
			const tools = getCurrentTools(context.messages);
			const names = tools.map((tool: any) => tool.name);
			offered.push(names);
			offeredDeclarations.push(tools.map((tool: any) => ({ ...tool })));
			const last = context.messages.at(-1);
			const input = last?.role === "user" ? textOf(last.content) : "";
			let call: { name: string; arguments: Record<string, unknown> } | undefined;
			if (input.includes("CALL_BASH")) call = { name: "bash", arguments: { command: "touch should-not-exist" } };
			else if (input.includes("CALL_PRESENT_PLAN")) call = { name: "present_plan", arguments: { plan: "# Session plan\n\n- Inspect and use only read-only tools" } };
			const out: AssistantMessage = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [],
				stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
				usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 15,
					cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } },
			} as AssistantMessage;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: out });
				if (call) {
					const toolCall = { type: "toolCall" as const, id: `call-${++callId}`, name: call.name, arguments: call.arguments } as any;
					out.content.push(toolCall);
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: out });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.arguments), partial: out });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: out });
				} else {
					const text = "Done";
					out.content.push({ type: "text", text });
					stream.push({ type: "text_start", contentIndex: 0, partial: out });
					stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: out });
					stream.push({ type: "text_end", contentIndex: 0, content: text, partial: out });
				}
				stream.push({ type: "done", message: out, reason: call ? "toolUse" : "stop" });
				stream.end();
			});
			return stream;
		},
	});
	const model = runtime.getModel("fixture", "one");
	assert.ok(model);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, codemode: { mode: scripts?.mode ?? "on" } });
	const probe = (pi: ExtensionAPI) => {
		const tool = (name: string) => ({
			name, label: name, description: `Fixture ${name} tool`, parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text" as const, text: name }], details: {} }; },
		});
		if (scripts) {
			pi.registerTool({ ...tool("lookup"), exposure: "codemode" });
			return;
		}
		pi.registerTool(tool("custom_tool"));
		pi.registerTool(tool("context_search"));
		pi.registerTool(tool("task_list"));
	};
	const surface = [createCodemodeExtension(), history, workspace, doctor, probe];
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noSkills: true, noContextFiles: true,
		extensionFactories: !scripts ? [plan, probe] : scripts.planFirst ? [plan, ...surface] : [...surface, plan],
	});
	await resourceLoader.reload();
	const session = (await createAgentSession({
		cwd: dir, agentDir: dir, model, modelRuntime: runtime, settingsManager,
		sessionManager: SessionManager.inMemory(dir), resourceLoader,
	})).session;
	t.after(() => session.dispose());
	await session.bindExtensions({
		mode: "tui",
		onError: error => errors.push(error.error),
		uiContext: {
			notify() {},
			setStatus(key: string, value?: string) { statuses.set(key, value); },
			getEditorText: () => "",
			setEditorText() {},
			select: async () => undefined,
			confirm: async () => false,
			custom(factory: (...args: any[]) => any) {
				reviewPrompts++;
				return new Promise(resolve => {
					const built = factory(tui, theme, keys, (value: any) => {
						built?.dispose?.();
						resolve(value);
					});
					screen = built;
					built.focused = true;
				});
			},
		} as unknown as ExtensionUIContext,
	});
	async function runPlan(args: string) {
		const runner = session.extensionRunner;
		const command = runner.getCommand("plan");
		assert.ok(command);
		await command.handler(args, runner.createCommandContext());
	}
	return {
		dir, session, requests, offered, offeredDeclarations, errors, statuses,
		runPlan,
		get screen() { return screen; },
		get reviewPrompts() { return reviewPrompts; },
	};
}

for (const planFirst of [true, false]) {
	test(`Plan preserves the provider's prefix and removes script hints (Plan loaded ${planFirst ? "first" : "last"})`, async t => {
		const h = await fixture(t, { mode: "on", planFirst });
		h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
		await h.session.prompt("regular");
		const normal = h.offered[0];
		assert.ok(normal.includes("codemode"));
		assert.ok(!normal.includes("workspace__edit"));
		assert.ok(!normal.includes("pi_diagnostics"));
		const before = getCurrentSystemMessage(h.requests[0])!.sections!;
		assert.match(before.codemode!, /lookup/);
		assert.match(before.script_tools!, /workspace/);
		assert.match(before.diagnostics!, /pi_diagnostics/);

		await h.runPlan("on");
		await h.session.prompt("planning");
		await h.session.prompt("planning again");
		for (const i of [1, 2]) {
			assert.deepEqual([...h.offered[i]].sort(), ["context_read", "context_search", "context_stats", "present_plan", "read"]);
			const sections = getCurrentSystemMessage(h.requests[i])!.sections!;
			for (const key of ["codemode", "script_tools", "diagnostics"]) assert.equal(sections[key], undefined, key);
		}
		await h.runPlan("off");
		await h.session.prompt("regular again");
		assert.deepEqual([...h.offered[3]].sort(), [...normal].sort());
		const after = getCurrentSystemMessage(h.requests[3])!.sections!;
		for (const key of ["codemode", "script_tools", "diagnostics"]) assert.equal(after[key], before[key], key);
		for (const [i, prior] of h.requests.slice(0, -1).entries()) {
			assert.deepEqual(h.requests[i + 1].slice(0, prior.length), prior, `request ${i + 1} must only append`);
		}
		assert.deepEqual(h.errors, []);
	});
}

test("Plan first with Codemode only: keep readers usable and restore the normal loadout before reload", async t => {
	const h = await fixture(t, { mode: "only", planFirst: true });
	h.session.setActiveToolsByName([...h.session.getActiveToolNames().filter(n => n !== "context_search" && n !== "edit"), "codemode"]);
	await h.runPlan("on");
	await h.session.prompt("planning");
	assert.deepEqual([...h.offered[0]].sort(), ["context_read", "context_stats", "present_plan", "read"]);
	assert.equal(getCurrentSystemMessage(h.requests[0])!.sections!.codemode, undefined);
	assert.ok(!h.session.getActiveToolNames().includes("context_search"));
	await h.session.reload();
	await h.session.prompt("ordinary");
	assert.deepEqual(h.offered[1], ["codemode"]);
	assert.ok(h.session.getActiveToolNames().includes("read"));
	assert.ok(h.session.getActiveToolNames().includes("bash"));
	assert.ok(!h.session.getActiveToolNames().includes("edit"));
	assert.ok(!h.session.getActiveToolNames().includes("present_plan"));
	assert.deepEqual(h.errors, []);
});

test("real Pi loadout exposes present_plan schema only in plan mode and enforces blocking", async t => {
	const h = await fixture(t);
	assert.equal(h.session.getAllTools().some(tool => tool.name === "present_plan"), true);
	assert.equal(h.session.getActiveToolNames().includes("present_plan"), false);

	await h.session.prompt("before");
	const baseline = ["read", "bash", "edit", "write", "custom_tool", "context_search", "task_list"];
	assert.deepEqual(h.offered[0], baseline);
	assert.equal(h.session.getActiveToolNames().includes("present_plan"), false);
	assert.equal(h.session.getActiveToolNames().includes("bash"), true);

	await h.runPlan("on");
	assert.equal(h.statuses.get("statusline:plan"), "plan");
	await h.session.prompt("during");
	const planTools = ["read", "context_search", "task_list", "present_plan"];
	assert.deepEqual(h.offered.at(-1), planTools);
	const declaration = h.offeredDeclarations.at(-1)!.find(tool => tool.name === "present_plan");
	assert.ok(declaration, "present_plan must be declared to the provider in plan mode");
	assert.equal(declaration.description.includes("explicit review"), true);
	assert.equal(declaration.parameters.type, "object");
	assert.deepEqual(declaration.parameters.required, ["plan"]);
	assert.equal(h.offeredDeclarations.at(-1)!.some(tool => tool.name === "bash"), false);
	// Between prompts the filtered tools must not leak into /reload, /tree
	// or a later session. The next planned request will reapply the filter.
	assert.deepEqual([...h.session.getActiveToolNames()].sort(), [...baseline].sort());

	await h.session.prompt("CALL_BASH");
	assert.deepEqual(h.offered.at(-1), planTools);
	assert.equal(existsSync(join(h.dir, "should-not-exist")), false);
	const bashResult = lastToolResult(h.session.state.messages as any[]);
	assert.equal(bashResult?.isError, true);
	assert.match(bashResult!.text, /Tool bash not found/);
	assert.equal(h.errors.length, 0);

	const pending = h.session.prompt("CALL_PRESENT_PLAN");
	for (let i = 0; i < 200 && !h.screen; i++) await flush();
	assert.ok(h.screen, "present_plan should open the review screen");
	assert.equal(h.reviewPrompts, 1);
	assert.deepEqual(h.offered.at(-1), planTools);
	h.screen!.handleInput?.(left);
	h.screen!.handleInput?.(left);
	assert.match(h.screen!.render(60).join("\n"), /\[Approve\]/);
	h.screen!.handleInput?.(enter);
	await pending;
	const approved = lastToolResult(h.session.state.messages as any[]);
	assert.equal(approved?.isError, false);
	assert.match(approved!.text, /Plan approved/);
	assert.equal(h.statuses.get("statusline:plan"), undefined);
	assert.deepEqual(h.offered.at(-1), planTools); // Remaining turns of the same run stay filtered.

	await h.session.prompt("after approval");
	assert.deepEqual([...h.offered.at(-1)!].sort(), [...baseline].sort());
	assert.equal(h.session.getActiveToolNames().includes("present_plan"), false);
	assert.equal(h.session.getActiveToolNames().includes("bash"), true);
	const beforeOutside = h.reviewPrompts;
	await h.session.prompt("CALL_PRESENT_PLAN");
	assert.deepEqual([...h.offered.at(-1)!].sort(), [...baseline].sort());
	const outside = lastToolResult(h.session.state.messages as any[]);
	assert.equal(outside?.isError, true);
	assert.match(outside!.text, /Tool present_plan not found/);
	assert.equal(h.reviewPrompts, beforeOutside);

	await h.runPlan("off");
	await h.session.prompt("off");
	assert.deepEqual([...h.offered.at(-1)!].sort(), [...baseline].sort());
	assert.equal(h.errors.length, 0);
});
