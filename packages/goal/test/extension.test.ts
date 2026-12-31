import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionToolContext,
	type RegisteredCommand,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Activity } from "@nothankyouzzz/pi-contracts/activity";
import goal from "../src/index.ts";

const WORKER_ENV = ["PI_AGENT_ROLE", "PI_SUBAGENT_ID", "PI_SWARM_MEMBER"] as const;
const savedEnv = Object.fromEntries(WORKER_ENV.map(key => [key, process.env[key]]));
for (const key of WORKER_ENV) delete process.env[key];
after(() => {
	for (const key of WORKER_ENV) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

interface HarnessOptions {
	confirm?: boolean | ((title: string, message: string) => Promise<boolean> | boolean);
	hasUI?: boolean;
	session?: SessionManager;
}

interface ToolResult {
	content: { type: string; text?: string }[];
	details: Record<string, unknown>;
}

function harness(options: HarnessOptions = {}) {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const commands = new Map<string, RegisteredCommand>();
	const tools = new Map<string, ToolDefinition>();
	const activity: Activity[] = [];
	const notices: { text: string; level?: string }[] = [];
	const confirms: { title: string; message: string; signal?: AbortSignal }[] = [];
	const statuses = new Map<string, string>();
	const session = options.session ?? SessionManager.inMemory();
	const pi = {
		events: {
			emit(channel: string, data: Activity) {
				if (channel === "pi.activity.v1") activity.push(data);
				return true;
			},
			on() { return () => {}; },
		},
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => handlers.set(name, handlers.get(name)!.filter(h => h !== handler));
		},
		registerCommand(name: string, command: RegisteredCommand) { commands.set(name, command); },
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI;
	goal(pi);

	function makeCtx(overrides: { hasUI?: boolean; session?: SessionManager; signal?: AbortSignal } = {}) {
		const hasUI = overrides.hasUI ?? options.hasUI ?? true;
		return {
			hasUI,
			mode: "tui",
			cwd: "/tmp",
			sessionManager: overrides.session ?? session,
			signal: overrides.signal,
			ui: {
				confirm: async (title: string, message: string, confirmOptions?: { signal?: AbortSignal }) => {
					confirms.push({ title, message, signal: confirmOptions?.signal });
					return typeof options.confirm === "function" ? await options.confirm(title, message) : options.confirm ?? true;
				},
				notify(text: string, level?: string) { notices.push({ text, level }); },
				setStatus(key: string, value: string | undefined) {
					if (value === undefined) statuses.delete(key);
					else statuses.set(key, value);
				},
			},
		} as unknown as ExtensionContext;
	}
	const ctx = makeCtx();

	async function emit(name: string, event: Record<string, unknown>, customCtx?: ExtensionContext) {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) {
			const value = await handler(event, customCtx ?? ctx);
			if (value !== undefined) result = value;
		}
		return result;
	}

	return {
		activity,
		notices,
		confirms,
		statuses,
		session,
		ctx,
		makeCtx,
		handlers,
		commands,
		tools,
		command: (args: string, customCtx?: ExtensionContext) =>
			commands.get("goal")!.handler(args, (customCtx ?? ctx) as ExtensionCommandContext),
		report: (params: Record<string, unknown>, customCtx?: ExtensionContext, signal?: AbortSignal) =>
			tools.get("goal_report")!.execute(
				"call-1", params as never, signal, undefined, (customCtx ?? ctx) as ExtensionToolContext,
			) as Promise<ToolResult>,
		settle: (outcome = "completed", customCtx?: ExtensionContext, entries: unknown[] = [], canContinue = false) =>
			emit("agent_before_settle", { type: "agent_before_settle", outcome, entries, continue: false, context: { canContinue } }, customCtx),
		input: (text = "next prompt", customCtx?: ExtensionContext) =>
			emit("input", { type: "input", text, source: "interactive" }, customCtx),
		startPrompt: (customCtx?: ExtensionContext) => {
			const event = { type: "before_agent_start", messageType: "user", prompt: "next", systemPromptOptions: { sections: {} as Record<string, string> } };
			return emit("before_agent_start", event, customCtx).then(() => event);
		},
	};
}

test("manual goal is silent on the next prompt and never starts a model turn", async () => {
	const h = harness();
	assert.equal(h.commands.has("goal"), true);
	assert.equal(h.tools.has("goal_report"), true);
	await h.command("status");
	assert.match(h.notices.at(-1)!.text, /No active goal/);

	const condition = "完成 secret 秘密 condition";
	await h.command(condition);
	assert.equal(h.confirms.length, 0);
	assert.match(h.notices.at(-1)!.text, /manual tracking/);
	assert.equal(h.statuses.get("statusline:goal"), "goal");
	assert.equal(h.activity.at(-1)!.state, "running");
	assert.equal(h.activity.at(-1)!.detail, "manual guidance");
	assert.doesNotMatch(JSON.stringify(h.activity), /secret|秘密/);

	const event = await h.startPrompt();
	assert.match(event.systemPromptOptions.sections.goal, /goal_report/);
	assert.match(event.systemPromptOptions.sections.goal, /Do not request or assume new permissions/);
	assert.match(event.systemPromptOptions.sections.goal, /完成 secret 秘密 condition/);
	assert.equal(h.activity.length, 1);

	await h.command("status");
	assert.match(h.notices.at(-1)!.text, /State: running · follow-up: manual/);
	assert.match(h.notices.at(-1)!.text, /Evidence: none/);

	await h.command("clear");
	assert.equal(h.activity.at(-1)!.state, "removed");
	assert.equal(h.statuses.has("statusline:goal"), false);
	const cleared = await h.startPrompt();
	assert.deepEqual(cleared.systemPromptOptions.sections, {});

	await h.command("");
	assert.match(h.notices.at(-1)!.text, /No active goal/);

	// Branch changes clear manual goals and stop injecting guidance into other branches.
	await h.command("manual branch goal");
	assert.equal(h.statuses.get("statusline:goal"), "goal");
	await h.handlers.get("session_tree")![0]({ type: "session_tree" }, h.ctx);
	assert.equal(h.statuses.has("statusline:goal"), false);
	assert.equal(h.activity.at(-1)!.state, "removed");
	const otherBranch = await h.startPrompt();
	assert.deepEqual(otherBranch.systemPromptOptions.sections, {});
	await h.command("status");
	assert.match(h.notices.at(-1)!.text, /No active goal/);
});

test("auto follow-up requires explicit confirmation, respects 2-turn budget and prompt policy", async () => {
	const denied = harness({ confirm: false });
	await denied.command("--continue ship release");
	assert.equal(denied.confirms.length, 1);
	assert.match(denied.confirms[0].message, /billable/);
	assert.match(denied.confirms[0].message, /up to 2 automatic follow-up turns/);
	assert.equal(denied.activity.length, 0);
	assert.equal(denied.statuses.size, 0);
	assert.equal(await denied.settle(), undefined);

	const h = harness({ confirm: true });
	await h.command("--continue ship release");
	assert.equal(h.confirms.length, 1);
	assert.equal(h.statuses.get("statusline:goal"), "goal 0/2");
	assert.equal(h.activity.at(-1)!.detail, "auto follow-up 0/2");
	// No automatic turn before the first user prompt starts the goal.
	assert.equal(await h.settle(), undefined);
	assert.equal(h.statuses.get("statusline:goal"), "goal 0/2");
	assert.deepEqual(await h.input("start the goal"), { action: "continue" });
	const guidance = await h.startPrompt();
	assert.match(guidance.systemPromptOptions.sections.goal, /ship release/);

	// Real host preview has canContinue=false until our entry is proposed.
	let decision = await h.settle("completed", undefined, [], false) as { entries: { type: string; customType: string; content: string; display: boolean }[]; continue: boolean };
	assert.equal(decision.continue, true);
	assert.equal(decision.entries.length, 1);
	assert.equal(decision.entries[0].type, "custom_message");
	assert.equal(decision.entries[0].customType, "goal-followup");
	assert.equal(decision.entries[0].display, false);
	assert.match(decision.entries[0].content, /ship release/);
	assert.match(decision.entries[0].content, /goal_report/);
	assert.match(decision.entries[0].content, /Stop when the user must confirm/);
	assert.equal(h.statuses.get("statusline:goal"), "goal 1/2");

	// No new evidence after the first follow-up stops auto mode.
	assert.equal(await h.settle(), undefined);
	assert.equal(h.statuses.get("statusline:goal"), "goal");
	assert.match(h.notices.at(-1)!.text, /no new progress/);
	assert.equal(await h.settle(), undefined);

	const bounded = harness({ confirm: true });
	await bounded.command("--continue work");
	assert.equal(await bounded.settle(), undefined);
	await bounded.input();
	assert.equal(((await bounded.settle()) as { continue: boolean }).continue, true);
	await bounded.report({ outcome: "progress", evidence: ["check A"] });
	assert.equal(((await bounded.settle()) as { continue: boolean }).continue, true);
	assert.equal(bounded.statuses.get("statusline:goal"), "goal");
	assert.equal(await bounded.settle(), undefined);
	await bounded.report({ outcome: "progress", evidence: ["check B"] });
	assert.equal(await bounded.settle(), undefined);
});

test("pending auto confirmation is invalidated by session reset or abort", async () => {
	let release!: (value: boolean) => void;
	const h = harness({ confirm: () => new Promise<boolean>(resolve => { release = resolve; }) });
	const pending = h.command("--continue ship later");
	assert.equal(h.confirms.length, 1);
	await h.handlers.get("session_tree")![0]({ type: "session_tree" }, h.ctx);
	release(true);
	await pending;
	assert.equal(h.statuses.has("statusline:goal"), false);
	assert.equal(h.activity.length, 0);
	assert.match(h.notices.at(-1)!.text, /session changed/i);
	assert.equal((await h.startPrompt()).systemPromptOptions.sections.goal, undefined);

	const controller = new AbortController();
	const aborted = harness({ confirm: () => new Promise<boolean>(resolve => { release = resolve; }) });
	const ctx = aborted.makeCtx({ signal: controller.signal });
	const pendingAbort = aborted.command("--continue ship abort", ctx);
	assert.equal(aborted.confirms.length, 1);
	assert.equal(aborted.confirms[0].signal, controller.signal);
	controller.abort();
	release(true);
	await pendingAbort;
	assert.equal(aborted.statuses.has("statusline:goal"), false);
	assert.equal(aborted.activity.length, 0);
	assert.equal((await aborted.startPrompt(ctx)).systemPromptOptions.sections.goal, undefined);
});

test("auto stops on user redirect, abort, error, session change and session tree", async () => {
	const input = harness({ confirm: true });
	await input.command("--continue work");
	// First input starts the goal and keeps auto mode for the prompt run.
	assert.deepEqual(await input.input("start work"), { action: "continue" });
	assert.equal(input.statuses.get("statusline:goal"), "goal 0/2");
	assert.deepEqual(await input.input("redirect"), { action: "continue" });
	assert.equal(input.statuses.get("statusline:goal"), "goal");
	assert.match(input.activity.at(-1)!.detail ?? "", /auto stopped: user input/);
	assert.equal(await input.settle(), undefined);

	const abortedSettled = harness({ confirm: true });
	await abortedSettled.command("--continue work");
	await abortedSettled.handlers.get("agent_settled")![0]({ type: "agent_settled", aborted: true }, abortedSettled.ctx);
	assert.equal(abortedSettled.statuses.get("statusline:goal"), "goal");
	assert.match(abortedSettled.notices.at(-1)!.text, /run aborted/);
	assert.equal(await abortedSettled.settle(), undefined);

	const abortedSignal = harness({ confirm: true });
	await abortedSignal.command("--continue work");
	const signalCtx = abortedSignal.makeCtx({ signal: AbortSignal.abort() });
	assert.equal(await abortedSignal.settle("completed", signalCtx), undefined);
	assert.equal(abortedSignal.statuses.get("statusline:goal"), "goal");

	const errored = harness({ confirm: true });
	await errored.command("--continue work");
	assert.equal(await errored.settle("error"), undefined);
	assert.match(errored.notices.at(-1)!.text, /run failed/);
	assert.match(errored.activity.at(-1)!.detail ?? "", /auto stopped: run failed/);
	assert.equal(await errored.settle(), undefined);

	const changed = harness({ confirm: true });
	await changed.command("--continue work");
	const otherSession = SessionManager.inMemory();
	const otherCtx = changed.makeCtx({ session: otherSession });
	assert.equal(await changed.settle("completed", otherCtx), undefined);
	assert.equal(changed.statuses.has("statusline:goal"), false);
	assert.equal(changed.activity.at(-1)!.state, "removed");
	assert.equal(await changed.startPrompt(otherCtx).then(e => e.systemPromptOptions.sections.goal), undefined);

	const tree = harness({ confirm: true });
	assert.equal(tree.handlers.has("agent_before_settle"), false);
	await tree.command("--continue work");
	assert.equal(tree.handlers.get("agent_before_settle")?.length, 1);
	await tree.handlers.get("session_tree")![0]({ type: "session_tree" }, tree.ctx);
	assert.equal(tree.handlers.get("agent_before_settle")?.length, 0);
	assert.equal(tree.statuses.has("statusline:goal"), false);
	assert.equal(tree.activity.at(-1)!.state, "removed");
	assert.equal(await tree.settle(), undefined);
	assert.equal((await tree.startPrompt()).systemPromptOptions.sections.goal, undefined);

	const started = harness({ confirm: true });
	await started.command("--continue work");
	await started.handlers.get("session_start")![0]({ type: "session_start", reason: "new" }, started.ctx);
	assert.equal(started.statuses.has("statusline:goal"), false);
	assert.equal(started.activity.at(-1)!.state, "removed");
	assert.equal(await started.settle(), undefined);
});

test("goal_report enforces evidence and verification or explicit blockers, and updates activity", async () => {
	const h = harness();
	await assert.rejects(() => h.report({ outcome: "progress", evidence: ["x"] }), /No active goal/);
	await h.command("secret 秘密 goal");
	await assert.rejects(() => h.report({ outcome: "progress" }), /new evidence/);
	const progress = await h.report({ outcome: "progress", evidence: ["private evidence"] });
	assert.match(progress.content[0].text ?? "", /Recorded 1 new evidence/);
	assert.equal(progress.details.outcome, "progress");
	assert.doesNotMatch(JSON.stringify(h.activity), /secret|秘密|private/);
	assert.doesNotMatch([...h.statuses.values()].join(" "), /secret|秘密|private/);

	await assert.rejects(() => h.report({ outcome: "done", evidence: ["done evidence"] }), /human verification/);
	const done = await h.report({ outcome: "done", evidence: ["done evidence"], verification: "check manually" });
	assert.match(done.content[0].text ?? "", /Human verification: check manually/);
	assert.equal(h.activity.at(-1)!.state, "done");
	assert.equal(h.activity.at(-1)!.label, "Goal done");
	assert.equal(h.statuses.get("statusline:goal"), "goal done");
	assert.doesNotMatch(JSON.stringify(h.activity), /check manually|done evidence/);
	await assert.rejects(() => h.report({ outcome: "progress", evidence: ["later"] }), /already closed/);

	const blocked = harness();
	await blocked.command("--continue blocked goal");
	await assert.rejects(() => blocked.report({ outcome: "blocked" }), /requires a reason/);
	const blockedResult = await blocked.report({ outcome: "blocked", reason: "private reason" });
	assert.match(blockedResult.content[0].text ?? "", /reported blocked/);
	assert.equal(blocked.activity.at(-1)!.state, "failed");
	assert.equal(blocked.activity.at(-1)!.label, "Goal blocked");
	assert.equal(blocked.statuses.get("statusline:goal"), "goal blocked");
	assert.equal(await blocked.settle(), undefined);
	assert.doesNotMatch(JSON.stringify(blocked.activity), /private reason/);

	const waiting = harness();
	await waiting.command("--continue wait goal");
	await assert.rejects(() => waiting.report({ outcome: "needs_confirmation" }), /requires a reason/);
	await waiting.report({ outcome: "needs_confirmation", reason: "confirm step" });
	assert.equal(waiting.activity.at(-1)!.state, "waiting");
	assert.equal(waiting.activity.at(-1)!.label, "Goal needs confirmation");
	assert.equal(waiting.statuses.get("statusline:goal"), "goal wait");
	assert.equal(await waiting.settle(), undefined);

	const signal = harness();
	await signal.command("report goal");
	await assert.rejects(() => signal.report({ outcome: "progress", evidence: ["x"] }, signal.ctx, AbortSignal.abort()), /cancelled/);
	await signal.command("status");
	assert.match(signal.notices.at(-1)!.text, /Evidence: none/);
});

test("workers skip the goal extension entirely", async (t) => {
	for (const key of WORKER_ENV) delete process.env[key];
	process.env.PI_AGENT_ROLE = "worker";
	t.after(() => {
		for (const key of WORKER_ENV) delete process.env[key];
	});
	const h = harness();
	assert.equal(h.commands.size, 0);
	assert.equal(h.tools.size, 0);
	assert.equal(h.handlers.size, 0);
	assert.equal(h.activity.length, 0);
	assert.equal(h.statuses.size, 0);
});
