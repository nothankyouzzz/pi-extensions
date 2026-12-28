import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, RegisteredCommand, ToolDefinition } from "@earendil-works/pi-coding-agent";
import doctor from "../src/index.ts";

const sourceInfo = { source: "local", path: "/private/project/extension.ts", scope: "user", origin: "top-level" };
function fixture(t: TestContext) {
	t.mock.property(process, "env", { ...process.env, PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "" });
	let id = "session-a";
	const notices: { text: string; type: string }[] = [];
	const ctx = {
		mode: "tui", hasUI: true,
		ui: { notify(text: string, type: string) { notices.push({ text, type }); } },
		sessionManager: { getSessionId: () => id, getBranch: () => assert.fail("must not read the conversation") },
	} as unknown as ExtensionContext;
	const commands = ["history", "metrics"];
	const tools = ["context_search", "context_read", "context_stats"];
	const active = new Set(tools);
	let extras = true;
	function load(factory = doctor) {
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let command: RegisteredCommand, tool: ToolDefinition;
		factory({
			on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
				handlers.set(name, handler);
			},
			registerCommand(name: string, spec: RegisteredCommand) { assert.equal(name, "doctor"); command = spec; },
			registerTool(spec: ToolDefinition) { assert.equal(spec.name, "pi_diagnostics"); tool = spec; },
			getCommands: () => [
				...commands.map(name => ({ name, source: "extension", sourceInfo })),
				...(extras ? [{ name: "skill:verify", source: "skill", sourceInfo },
					{ name: "private-prompt", source: "prompt", sourceInfo }] : []),
			],
			getAllTools: () => [
				...tools.map(name => ({ name, exposure: "direct", sourceInfo, description: "private-description" })),
				...(extras ? [
					{ name: "bash", exposure: "direct", sourceInfo: { source: "builtin" } },
					{ name: "sdk_tool", exposure: "direct", sourceInfo: { source: "sdk" } },
					{ name: "mcp__test__tool", exposure: "direct", sourceInfo },
					{ name: "indirect", exposure: "deferred", sourceInfo },
					{ name: "namespaced", exposure: "direct", namespace: {}, sourceInfo },
				] : []),
			],
			getActiveTools: () => [...active].filter(name => tools.includes(name)),
		} as unknown as ExtensionAPI);
		return {
			fire(event: string, reason: string, context = ctx) { return handlers.get(event)?.({ type: event, reason }, context); },
			async query(args = "") { await command.handler(args, ctx as never); return notices.pop()!; },
			async check(names: string[]) {
				const result = await tool.execute("probe", { names }, undefined, undefined, ctx as never);
				return result.content.map(c => c.type === "text" ? c.text : "").join("");
			},
		};
	}
	return { ctx, commands, tools, active, notices, load, changeSession: () => { id = "session-b"; }, dropExtras: () => { extras = false; } };
}

test("a real module replacement warns once for missing registrations and does not lose evidence on another reload", async t => {
	const h = fixture(t);
	const old = h.load();
	await old.fire("resources_discover", "startup");
	assert.equal(h.notices.length, 0);
	await old.fire("session_shutdown", "reload");
	h.tools.length = h.commands.length = 0;
	h.dropExtras();
	const { default: replacement } = await import(new URL("../src/index.ts?new-module", import.meta.url).href);
	const next = h.load(replacement);
	await next.fire("session_start", "reload");
	assert.equal(h.notices.length, 0);
	await next.fire("resources_discover", "reload");
	assert.equal(h.notices.length, 1);
	const notice = h.notices.pop()!;
	assert.equal(notice.type, "warning");
	assert.match(notice.text, /\/history/);
	assert.match(notice.text, /\/metrics/);
	assert.match(notice.text, /context_stats/);
	assert.match(notice.text, /Extension issues/);
	assert.doesNotMatch(notice.text, /private|mcp__|indirect|namespaced|skill:verify|bash|sdk_tool/);
	await next.fire("session_shutdown", "reload");
	const again = h.load();
	await again.fire("resources_discover", "reload");
	assert.equal(h.notices.length, 0);
	assert.match((await again.query()).text, /Missing: [^\n]*context_search/);
	await again.fire("session_shutdown", "reload");
	h.commands.push("history", "metrics");
	h.tools.push("context_read", "context_search", "context_stats");
	const fixed = h.load();
	await fixed.fire("resources_discover", "reload");
	assert.equal(h.notices.length, 0);
	assert.match((await fixed.query()).text, /0 missing/);
});

test("a v1 snapshot without the later missing-name list still detects losses", async t => {
	const h = fixture(t);
	const slot = Symbol.for("@nothankyouzzz/pi-doctor/reload/v1");
	const shared = globalThis as typeof globalThis & { [slot]: WeakMap<object, unknown> };
	shared[slot].set(h.ctx.sessionManager, { id: "session-a", names: new Set(["/history", "/old-command"]) });
	await h.load().fire("resources_discover", "reload");
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0].text, /\/old-command/);
});

test("ignore changes of activation, late registrations, builtins, skills, prompts and indirect tools", async t => {
	const h = fixture(t);
	await h.load().fire("session_shutdown", "reload");
	h.active.clear();
	h.dropExtras();
	const next = h.load();
	const late = h.tools.pop()!;
	await next.fire("session_start", "reload");
	h.tools.push(late);
	await next.fire("resources_discover", "reload");
	assert.equal(h.notices.length, 0);
	const text = await next.check(["context_search", "/metrics", "not_installed"]);
	assert.match(text, /context_search: registered, inactive/);
	assert.match(text, /\/metrics: registered/);
	assert.match(text, /not_installed: not registered/);
	assert.doesNotMatch(text, /private-description|private\/project/);
	assert.equal(h.active.size, 0);
});

test("show current registrations before first reload and reject invalid lookups without echoing raw input", async t => {
	const h = fixture(t);
	const current = h.load();
	const text = (await current.query("/history context_read /skill:verify")).text;
	assert.match(text, /No reload comparison/);
	assert.match(text, /context_read: registered, active/);
	assert.match(text, /\/skill:verify: registered/);
	assert.equal((await current.query("x ".repeat(13))).type, "warning");
	assert.doesNotMatch((await current.query("private\x1b[31m")).text, /private|\x1b/);
});

test("one session cannot consume another session's snapshot and noninteractive clients get no automatic notice", async t => {
	const h = fixture(t);
	await h.load().fire("session_shutdown", "reload");
	h.commands.length = 0;
	const other = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager } } as ExtensionContext;
	await h.load().fire("resources_discover", "reload", other);
	h.changeSession();
	await h.load().fire("resources_discover", "reload");
	await h.load().fire("session_shutdown", "reload");
	h.tools.length = 0;
	await h.load().fire("resources_discover", "reload", { ...h.ctx, mode: "rpc" });
	assert.equal(h.notices.length, 0);
});

test("workers get no diagnostics command, tool or listeners", t => {
	t.mock.property(process, "env", { ...process.env, PI_AGENT_ROLE: "worker" });
	doctor({} as ExtensionAPI);
});
