import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import permissions, { JOB_PERMISSION_CHANNEL, type JobPermissionDecision } from "../src/index.ts";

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
	dir?: string;
	trusted?: boolean;
	confirm?: boolean | ((title: string, message: string) => Promise<boolean> | boolean);
}

function projectFile(dir: string) {
	return join(dir, ".pi", "permissions.json");
}

function seedProject(dir: string, value: unknown) {
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(projectFile(dir), typeof value === "string" ? value : JSON.stringify(value));
}

function harness(t: TestContext, options: HarnessOptions = {}) {
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pi-permissions-"));
	if (!options.dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
	const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
	const listeners = new Map<string, ((data: unknown) => void)[]>();
	const commands = new Map<string, any>();
	const notices: { text: string; level?: string }[] = [];
	const confirms: { title: string; message: string; options: any }[] = [];
	const writes = { activeTools: 0, tools: 0, shortcuts: 0 };
	const pi = {
		events: {
			on(channel: string, handler: (data: unknown) => void) {
				listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
				return () => {};
			},
			emit(channel: string, data: unknown) {
				for (const handler of listeners.get(channel) ?? []) handler(data);
			},
		},
		on(name: string, handler: (event: any, ctx: any) => any) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => {};
		},
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerTool() { writes.tools++; throw new Error("permissions must not register tools"); },
		setActiveTools() { writes.activeTools++; throw new Error("permissions must not change active tools"); },
		registerShortcut() { writes.shortcuts++; throw new Error("permissions must not register shortcuts"); },
	} as unknown as ExtensionAPI;
	permissions(pi);

	let confirmAnswer = options.confirm ?? true;
	const state = { trusted: options.trusted ?? true };
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: dir,
		signal: undefined as AbortSignal | undefined,
		isProjectTrusted: () => state.trusted,
		ui: {
			async confirm(title: string, message: string, confirmOptions?: any) {
				confirms.push({ title, message, options: confirmOptions });
				return typeof confirmAnswer === "function" ? await confirmAnswer(title, message) : confirmAnswer;
			},
			notify(text: string, level?: string) { notices.push({ text, level }); },
		},
	} as unknown as ExtensionContext;

	async function emit(name: string, event: any = {}, customCtx: ExtensionContext = ctx) {
		const results: any[] = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, customCtx));
		return results;
	}
	async function start() {
		await emit("session_start", { type: "session_start", reason: "startup" });
	}
	async function shutdown() {
		await emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	}
	async function tool(toolName: string, input: Record<string, unknown> = {}) {
		const event = { type: "tool_call", toolCallId: "call-1", toolName, input };
		const results = await emit("tool_call", event);
		return { result: results.find(value => value !== undefined) as { block?: boolean; reason?: string } | undefined, results, event };
	}
	async function command(args: string) {
		const registered = commands.get("permissions");
		assert.ok(registered, "permissions command must be registered");
		await registered.handler(args, ctx);
	}
	function jobPermission(customCtx: ExtensionContext = ctx): JobPermissionDecision | undefined {
		let check: ((context: ExtensionContext) => JobPermissionDecision) | undefined;
		pi.events.emit(JOB_PERMISSION_CHANNEL, (offer: unknown) => {
			if (typeof offer === "function") check = offer as (context: ExtensionContext) => JobPermissionDecision;
		});
		return check?.(customCtx);
	}
	return {
		dir, ctx, commands, notices, confirms, writes,
		start, shutdown, emit, tool, command, jobPermission,
		setConfirm(value: typeof confirmAnswer) { confirmAnswer = value; },
		setTrusted(value: boolean) { state.trusted = value; },
		addHandler(name: string, handler: (event: any, ctx: any) => any) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
	};
}

test("no rules are opt-in no-ops: tool calls pass through and startup writes nothing", async t => {
	const h = harness(t);
	await h.start();
	const { result, event } = await h.tool("bash", { command: "echo ok" });
	assert.equal(result, undefined);
	assert.deepEqual(event.input, { command: "echo ok" });
	assert.equal(existsSync(projectFile(h.dir)), false);
	assert.equal(h.notices.length, 0);
	assert.deepEqual(h.writes, { activeTools: 0, tools: 0, shortcuts: 0 });
});

test("session rules add, list, remove and explain deny, ask and approval decisions", async t => {
	const h = harness(t);
	await h.start();

	await h.command("add deny bash dangerous shell");
	assert.match(h.notices.at(-1)!.text, /Added session deny rule for tool "bash" — dangerous shell\./);
	await h.command("list");
	const listed = h.notices.at(-1)!.text;
	assert.match(listed, /not OS isolation/);
	assert.match(listed, /Session rules:\s+bash deny — dangerous shell/);
	assert.match(listed, /Project rules \(trusted\):\s+\(none\)/);
	assert.equal(existsSync(projectFile(h.dir)), false);

	const denied = await h.tool("bash", { command: "rm -rf /" });
	assert.equal(denied.result?.block, true);
	assert.match(denied.result!.reason!, /Matched deny rule for tool "bash" \(session scope\): dangerous shell\./);
	assert.deepEqual(denied.event.input, { command: "rm -rf /" });
	assert.equal(h.confirms.length, 0);

	await h.command("add allow read");
	assert.equal((await h.tool("read")).result, undefined);

	await h.command("add ask write confirm writes");
	h.ctx.mode = "print";
	h.ctx.hasUI = false;
	const unavailable = await h.tool("write");
	assert.equal(unavailable.result?.block, true);
	assert.match(unavailable.result!.reason!, /interactive approval is unavailable in this noninteractive session\. Matched ask rule for tool "write" \(session scope\): confirm writes\./);
	assert.equal(h.confirms.length, 0);

	h.ctx.mode = "tui";
	h.ctx.hasUI = true;
	h.setConfirm(true);
	assert.equal((await h.tool("write")).result, undefined);
	assert.equal(h.confirms.length, 1);
	assert.match(h.confirms[0]!.message, /Matched ask rule for tool "write" \(session scope\): confirm writes\./);
	assert.match(h.confirms[0]!.message, /No new rule is saved/);
	await h.command("list");
	assert.match(h.notices.at(-1)!.text, /write ask — confirm writes/);
	assert.doesNotMatch(h.notices.at(-1)!.text, /write allow/);

	h.setConfirm(false);
	const declined = await h.tool("write");
	assert.equal(declined.result?.block, true);
	assert.match(declined.result!.reason!, /approval was declined\. Matched ask rule for tool "write" \(session scope\): confirm writes\./);

	await h.command("remove bash");
	assert.match(h.notices.at(-1)!.text, /Removed session rule for tool "bash"\./);
	assert.equal((await h.tool("bash")).result, undefined);
	await h.command("remove bash");
	assert.match(h.notices.at(-1)!.text, /No session rule for tool "bash"\./);
	await h.command("add nope bash");
	assert.equal(h.notices.at(-1)!.level, "error");
	assert.equal((await h.tool("bash")).result, undefined);
	assert.equal(existsSync(projectFile(h.dir)), false);
	assert.deepEqual(h.writes, { activeTools: 0, tools: 0, shortcuts: 0 });
});

test("job ask previews are local and never copied into refusal reasons", async t => {
	const h = harness(t, { confirm: false });
	await h.start();
	await h.command("add ask monitor_start");
	const command = "printf start\nprintf end";
	const { result } = await h.tool("job_start", { command });
	assert.equal(result?.block, true);
	assert.equal(h.confirms.length, 1);
	assert.ok(h.confirms[0].message.includes(JSON.stringify(command)));
	assert.ok(h.confirms[0].message.includes(h.dir));
	assert.doesNotMatch(result!.reason!, /printf/);
	assert.ok(!result!.reason!.includes(h.dir));
});

test("allow rules never override other extensions or native checks", async t => {
	const h = harness(t);
	await h.start();
	await h.command("add allow bash");
	h.addHandler("tool_call", () => ({ block: true, reason: "Plan mode is read-only: bash blocked" }));
	const { result, results } = await h.tool("bash", { command: "touch should-not-exist" });
	assert.equal(results[0], undefined);
	assert.equal(result?.block, true);
	assert.match(result!.reason!, /Plan mode is read-only/);
	assert.deepEqual(h.writes, { activeTools: 0, tools: 0, shortcuts: 0 });
});

test("project rules require trust, load only when trusted and change only on explicit commands", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-permissions-project-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = projectFile(root);
	const seeded = { version: 1, rules: [{ tool: "bash", action: "deny", reason: "project shell" }] };
	seedProject(root, seeded);

	const untrusted = harness(t, { dir: root, trusted: false });
	await untrusted.start();
	assert.equal((await untrusted.tool("bash")).result, undefined);
	await untrusted.command("add deny write project no project edits");
	assert.equal(untrusted.notices.at(-1)!.level, "warning");
	assert.match(untrusted.notices.at(-1)!.text, /require a trusted project/);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), seeded);
	await untrusted.command("list");
	assert.match(untrusted.notices.at(-1)!.text, /Project rules \(ignored until this project is trusted\)/);
	assert.doesNotMatch(untrusted.notices.at(-1)!.text, /project shell/);

	const trusted = harness(t, { dir: root, trusted: true });
	await trusted.start();
	const blocked = await trusted.tool("bash");
	assert.equal(blocked.result?.block, true);
	assert.match(blocked.result!.reason!, /Matched deny rule for tool "bash" \(project scope\): project shell\./);
	await trusted.command("list");
	assert.match(trusted.notices.at(-1)!.text, /Project rules \(trusted\):\s+bash deny — project shell/);
	await trusted.command("remove bash project");
	assert.match(trusted.notices.at(-1)!.text, /Removed project rule for tool "bash"/);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 1, rules: [] });
	assert.equal((await trusted.tool("bash")).result, undefined);
	await trusted.command("remove bash project");
	assert.equal(trusted.notices.at(-1)!.level, "warning");

	await trusted.command("add ask bash project confirm shell");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		version: 1, rules: [{ tool: "bash", action: "ask", reason: "confirm shell" }],
	});
	trusted.setConfirm(false);
	const asked = await trusted.tool("bash");
	assert.equal(asked.result?.block, true);
	assert.match(asked.result!.reason!, /approval was declined\. Matched ask rule for tool "bash" \(project scope\): confirm shell\./);
	trusted.setConfirm(true);
	assert.equal((await trusted.tool("bash")).result, undefined);

	await trusted.command("add allow bash session explicit session allow");
	assert.equal((await trusted.tool("bash")).result, undefined);
	await trusted.command("remove bash session");
	assert.equal((await trusted.tool("bash")).result, undefined); // still project ask, now confirmed
	trusted.setConfirm(false);
	const projectAsk = await trusted.tool("bash");
	assert.match(projectAsk.result!.reason!, /Matched ask rule for tool "bash" \(project scope\)/);
});

test("malformed project files fail closed until fixed, and session rules still explain themselves", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-permissions-broken-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = projectFile(root);
	seedProject(root, "{not json");
	const h = harness(t, { dir: root, trusted: true });
	await h.start();
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.text, /could not be loaded/);

	const before = readFileSync(file, "utf8");
	const blocked = await h.tool("read");
	assert.equal(blocked.result?.block, true);
	assert.match(blocked.result!.reason!, /project rules could not be loaded .*\.pi\/permissions\.json/);
	await h.command("list");
	assert.match(h.notices.at(-1)!.text, /Project rules \(unavailable:/);
	await h.command("add deny write project nope");
	assert.equal(h.notices.at(-1)!.level, "error");
	assert.equal(readFileSync(file, "utf8"), before);

	await h.command("add deny bash session explicit deny");
	const denied = await h.tool("bash");
	assert.equal(denied.result?.block, true);
	assert.match(denied.result!.reason!, /Matched deny rule for tool "bash" \(session scope\): explicit deny\./);

	seedProject(root, { version: 1, rules: [{ tool: "write", action: "ask" }] });
	await h.command("list");
	assert.match(h.notices.at(-1)!.text, /write ask/);
	assert.equal((await h.tool("read")).result, undefined);
});

test("workers still enforce rules but cannot register the command; ask always blocks", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-permissions-worker-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	seedProject(root, {
		version: 1,
		rules: [{ tool: "bash", action: "deny", reason: "no shell" }, { tool: "write", action: "ask", reason: "confirm" }],
	});
	process.env.PI_AGENT_ROLE = "worker";
	try {
		const h = harness(t, { dir: root, trusted: true, confirm: true });
		await h.start();
		assert.equal(h.commands.has("permissions"), false);
		const denied = await h.tool("bash");
		assert.equal(denied.result?.block, true);
		assert.match(denied.result!.reason!, /Matched deny rule for tool "bash" \(project scope\): no shell\./);
		const ask = await h.tool("write");
		assert.equal(ask.result?.block, true);
		assert.match(ask.result!.reason!, /interactive approval is unavailable in this noninteractive session\. Matched ask rule for tool "write" \(project scope\): confirm\./);
		assert.equal(h.confirms.length, 0);
	} finally {
		delete process.env.PI_AGENT_ROLE;
	}
});

test("session resets clear rules and in-flight confirmations become stale", async t => {
	let release: ((value: boolean) => void) | undefined;
	const h = harness(t, {
		confirm: () => new Promise<boolean>(resolve => { release = resolve; }),
	});
	await h.start();
	await h.command("add ask bash confirm each shell");
	const pending = h.tool("bash");
	while (h.confirms.length === 0) await new Promise(resolve => setImmediate(resolve));
	await h.start();
	release!(true);
	const stale = await pending;
	assert.equal(stale.result?.block, true);
	assert.match(stale.result!.reason!, /session changed while approval was pending\. Matched ask rule for tool "bash" \(session scope\): confirm each shell\./);
	assert.equal((await h.tool("bash")).result, undefined);

	await h.command("add deny bash keep");
	assert.equal((await h.tool("bash")).result?.block, true);
	await h.shutdown();
	assert.equal((await h.tool("bash")).result, undefined);

	const aborted = harness(t);
	await aborted.start();
	await aborted.command("add ask bash always ask");
	aborted.ctx.signal = AbortSignal.abort();
	const cancelled = await aborted.tool("bash");
	assert.equal(cancelled.result?.block, true);
	assert.match(cancelled.result!.reason!, /approval was cancelled/);
	assert.equal(aborted.confirms.length, 0);
});

test("a late yes cannot outlive a branch change or overrule a new deny", async t => {
	const h = harness(t);
	await h.start();
	await h.command("add ask read confirm");
	h.setConfirm(async () => { await h.emit("session_tree"); return true; });
	assert.equal((await h.tool("read")).result?.block, true);
	h.setConfirm(async () => { await h.command("add deny read changed"); return true; });
	const response = (await h.tool("read")).result;
	assert.equal(response?.block, true);
	assert.match(response!.reason!, /deny.*changed/);
});

test("scheduled jobs receive a synchronous monitor_start decision from the shared rules", async t => {
	const h = harness(t);
	await h.start();
	assert.deepEqual(h.jobPermission(), { decision: "allow", reason: "No explicit rule" });
	await h.command("add ask monitor_start confirm scheduled jobs");
	assert.deepEqual(h.jobPermission(), {
		decision: "ask",
		reason: 'Matched ask rule for tool "monitor_start" (session scope): confirm scheduled jobs.',
	});
	await h.command("add deny monitor_start no scheduled shell");
	assert.deepEqual(h.jobPermission(), {
		decision: "deny",
		reason: 'Matched deny rule for tool "monitor_start" (session scope): no scheduled shell.',
	});
	await h.command("add allow monitor_start explicit session allow");
	assert.deepEqual(h.jobPermission(), {
		decision: "allow",
		reason: 'Matched allow rule for tool "monitor_start" (session scope): explicit session allow.',
	});
	assert.deepEqual(h.writes, { activeTools: 0, tools: 0, shortcuts: 0 });
});

test("scheduled job checks honor project trust for the supplied context", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-permissions-job-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	seedProject(root, { version: 1, rules: [{ tool: "monitor_start", action: "deny", reason: "no project jobs" }] });
	const untrusted = harness(t, { dir: root, trusted: false });
	await untrusted.start();
	assert.deepEqual(untrusted.jobPermission(), { decision: "allow", reason: "No explicit rule" });
	const trusted = harness(t, { dir: root, trusted: true });
	await trusted.start();
	assert.deepEqual(trusted.jobPermission(), {
		decision: "deny",
		reason: 'Matched deny rule for tool "monitor_start" (project scope): no project jobs.',
	});
});
