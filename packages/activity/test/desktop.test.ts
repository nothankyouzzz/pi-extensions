import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { settingsProviders } from "@nothankyouzzz/pi-kit/extension";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createDesktopNotifier, DESKTOP_MESSAGES, type DesktopProcess } from "../src/desktop.ts";
import { createFocusTracker } from "../src/focus.ts";
import { context, host } from "./fake.ts";
import { JobManager } from "../../jobs/src/manager.ts";
import { watchCommand } from "../../jobs/src/watch.ts";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function noWorker(t: { after(fn: () => void): void }) {
	const old = {
		role: process.env.PI_AGENT_ROLE,
		subagent: process.env.PI_SUBAGENT_ID,
		swarm: process.env.PI_SWARM_MEMBER,
	};
	delete process.env.PI_AGENT_ROLE;
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SWARM_MEMBER;
	t.after(() => {
		for (const [key, value] of [
			["PI_AGENT_ROLE", old.role],
			["PI_SUBAGENT_ID", old.subagent],
			["PI_SWARM_MEMBER", old.swarm],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

interface Call {
	command: string;
	args: readonly string[];
	options: { stdio: ["ignore", "pipe", "ignore"]; windowsHide: boolean; timeout: number };
}

function fakeSpawn() {
	const calls: Call[] = [];
	const children: {
		killed: number;
		emitClose(code: number | null): void;
		emitText(text: string): void;
		emitError(): void;
	}[] = [];
	const spawn = (
		command: string,
		args: readonly string[],
		options: Call["options"],
	) => {
		const listeners: { close?: (code: number | null) => void; error?: (error: Error) => void } = {};
		let write: ((data: Buffer) => void) | undefined;
		const child = {
			killed: 0,
			stdout: { on(_name: string, handler: (data: Buffer) => void) { write = handler; } },
			emitText(text: string) { write?.(Buffer.from(text)); },
			on(event: "close" | "error", listener: (value: never) => void) {
				if (event === "close") listeners.close = listener as (code: number | null) => void;
				else listeners.error = listener as (error: Error) => void;
				return child;
			},
			kill() {
				child.killed++;
				return true;
			},
			emitClose(code: number | null) { listeners.close?.(code); },
			emitError() { listeners.error?.(new Error("spawn failed")); },
		};
		calls.push({ command, args, options });
		children.push(child);
		return child as unknown as DesktopProcess;
	};
	return { calls, children, spawn };
}

const decode = (args: readonly string[]) => Buffer.from(args[args.length - 1], "base64").toString("utf16le");

test("focus tracker consumes only focus reports, restores terminal mode and supports fallback probes", async () => {
	const writes: string[] = [];
	const changes: boolean[] = [];
	let handler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
	let unsubscribed = 0;
	let probes = 0;
	const tracker = createFocusTracker({
		ui: {
			onTerminalInput(next) {
				handler = next;
				return () => { handler = undefined; unsubscribed++; };
			},
		},
		write: data => { writes.push(data); },
		onChange: focused => { changes.push(focused); },
		probe: async () => { probes++; return true; },
	});
	assert.equal(tracker.state, "unknown");
	assert.deepEqual(writes, ["\x1b[?1004h"]);
	assert.equal(await tracker.isFocused(), true);
	assert.equal(probes, 1);
	assert.equal(handler!("hello"), undefined);
	assert.deepEqual(handler!("\x1b[O"), { consume: true });
	assert.equal(tracker.state, "unfocused");
	assert.equal(await tracker.isFocused(), false);
	assert.equal(probes, 1);
	assert.deepEqual(handler!("\x1b[I"), { consume: true });
	assert.equal(tracker.state, "focused");
	assert.equal(await tracker.isFocused(), true);
	assert.equal(probes, 1);
	assert.deepEqual(changes, [false, true]);
	tracker.dispose();
	assert.deepEqual(writes, ["\x1b[?1004h", "\x1b[?1004l"]);
	assert.equal(unsubscribed, 1);
	tracker.dispose();
	assert.equal(writes.length, 2);
	assert.equal(await tracker.isFocused(), undefined);

	const broken = createFocusTracker({ probe: async () => { throw new Error("no probe"); } });
	assert.equal(await broken.isFocused(), undefined);
	broken.dispose();
});

test("native Windows uses a fixed system path, not a command resolved on PATH", async () => {
	const fake = fakeSpawn();
	const pending = createDesktopNotifier({ platform: "win32", wsl: false, spawn: fake.spawn }).notify("attention");
	assert.equal(fake.calls[0].command, String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
	fake.children[0].emitClose(0);
	assert.equal(await pending, "sent");
});

test("desktop privacy and focus policy pass fixed fields only", async () => {
	const fake = fakeSpawn();
	const notifier = createDesktopNotifier({ wsl: true, spawn: fake.spawn });
	const sent = notifier.notify("failed", { allowFocused: true, generic: true });
	const script = decode(fake.calls[0].args);
	assert.match(script, /\$allowFocused = \$true/);
	assert.match(script, /\$message = 'Pi update'/);
	assert.ok(!script.includes(DESKTOP_MESSAGES.failed));
	fake.children[0].emitClose(0);
	assert.equal(await sent, "sent");
});

test("desktop notifier uses a constant executable and fixed content, and maps skip/failure/cancel", async () => {
	const fake = fakeSpawn();
	const unavailable = createDesktopNotifier({ platform: "linux", wsl: false, spawn: fake.spawn });
	assert.equal(await unavailable.notify("attention"), "unavailable");
	assert.equal(fake.calls.length, 0);

	const notifier = createDesktopNotifier({
		wsl: true,
		executable: "/trusted/powershell.exe",
		spawn: fake.spawn,
		timeoutMs: 1234,
	});
	const first = notifier.notify("attention");
	assert.equal(fake.calls.length, 1);
	const attention = fake.calls[0];
	assert.equal(attention.command, "/trusted/powershell.exe");
	assert.deepEqual(attention.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand"]);
	assert.equal(attention.args.length, 6);
	assert.deepEqual(attention.options, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 1234 });
	const attentionScript = decode(attention.args);
	assert.match(attentionScript, new RegExp(DESKTOP_MESSAGES.attention));
	assert.match(attentionScript, /exit 10/);
	assert.match(attentionScript, /\$appId = 'Pi\.Activity'/);
	assert.match(attentionScript, /CreateToastNotifier\(\$appId\)/);
	assert.ok(attentionScript.includes(readFileSync(new URL("../src/windows/pi.png", import.meta.url)).toString("base64")));
	assert.doesNotMatch(attentionScript, /1AC14E77|LaunchUriAsync|Start-Process|Invoke-Expression/);
	assert.ok(attention.args.join(" ").length < 32000, "must fit CreateProcess command line");
	fake.children[0].emitClose(0);
	assert.equal(await first, "sent");

	const second = notifier.notify("finished");
	const finished = fake.calls[1];
	assert.equal(finished.command, attention.command);
	assert.deepEqual(finished.args.slice(0, 5), attention.args.slice(0, 5));
	const finishedScript = decode(finished.args);
	assert.match(finishedScript, new RegExp(DESKTOP_MESSAGES.finished));
	assert.notEqual(finished.args[5], attention.args[5]);
	fake.children[1].emitClose(10);
	assert.equal(await second, "skipped");

	const third = notifier.notify("attention");
	fake.children[2].emitClose(1);
	assert.equal(await third, "failed");

	const fourth = notifier.notify("attention");
	fake.children[3].emitError();
	assert.equal(await fourth, "failed");

	const fifth = notifier.notify("attention");
	notifier.cancelPending();
	assert.equal(fake.children[4].killed, 1);
	assert.equal(await fifth, "failed");
	fake.children[4].emitClose(0);
	assert.equal(fake.calls.length, 5);

	const throwing = createDesktopNotifier({
		wsl: true,
		spawn: () => { throw new Error("missing executable"); },
	});
	assert.equal(await throwing.notify("attention"), "failed");
});

test("Show resolves before the click listener exits; shutdown still releases the helper", async () => {
	const fake = fakeSpawn();
	const notifier = createDesktopNotifier({ wsl: true, spawn: fake.spawn });
	const sent = notifier.notify("test");
	fake.children[0].emitText("se");
	fake.children[0].emitText("nt\r\n");
	assert.equal(await sent, "sent");
	notifier.cancelPending();
	assert.equal(fake.children[0].killed, 1);
	fake.children[0].emitClose(null);
	const disabled = notifier.notify("failed");
	fake.children[1].emitClose(11);
	assert.equal(await disabled, "disabled");
	assert.equal(await notifier.notify("unexpected" as never), "failed");
	assert.equal(fake.calls.length, 2);
});

function profile(t: TestContext, now?: () => number) {
	noWorker(t);
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: dir });
	const desktopFile = join(dir, "activity.json");
	const fake = fakeSpawn();
	const options = { desktopFile, desktop: { wsl: true, spawn: fake.spawn }, write() {}, notifyDelayMs: 5, now };
	const ctx = context();
	const h = host(options);
	const command = h.commands.get("activity")!;
	const run = (action: string) => command.handler("desktop " + action, ctx.value);
	return { h, ctx, fake, desktopFile, options, run, command };
}

test("desktop on persists across reload, test bypasses only focus, off stops helpers and remove requires consent", async t => {
	const { h, ctx, fake, desktopFile, options, run, command } = profile(t);
	await h.fire("session_start", {}, ctx.value);
	assert.equal(command.getArgumentCompletions?.("desktop test"), null);
	assert.equal(command.getArgumentCompletions?.("desktop t")?.[0]?.value, "desktop test");
	assert.equal(existsSync(desktopFile), false);
	await run("test");
	assert.equal(fake.calls.length, 0);
	const install = run("on");
	assert.match(decode(fake.calls[0].args), /operation = 'install'/);
	assert.doesNotMatch(decode(fake.calls[0].args), /CreateToastNotifier/);
	fake.children[0].emitClose(0);
	await install;
	assert.deepEqual(JSON.parse(readFileSync(desktopFile, "utf8")), { desktop: true });
	assert.equal(ctx.inputListeners.size, 1);
	await h.fire("session_shutdown", {}, ctx.value);
	assert.equal(ctx.inputListeners.size, 0);
	const restored = host(options);
	await restored.fire("session_start", {}, ctx.value);
	assert.equal(ctx.terminalInput("\x1b[I"), true);
	const active = restored.commands.get("activity")!;
	const pending = active.handler("desktop test", ctx.value);
	assert.match(decode(fake.calls[1].args), /Pi notification test/);
	fake.children[1].emitText("sent\n");
	await pending;
	await active.handler("desktop off", ctx.value);
	assert.equal(fake.children[1].killed, 1);
	assert.equal(ctx.inputListeners.size, 0);
	assert.deepEqual(JSON.parse(readFileSync(desktopFile, "utf8")), { desktop: false });
	ctx.ui.confirm = async () => false;
	await active.handler("desktop remove", ctx.value);
	assert.equal(fake.calls.length, 2);
	ctx.ui.confirm = async () => true;
	const removed = active.handler("desktop remove", ctx.value);
	await Promise.resolve();
	assert.match(decode(fake.calls[2].args), /operation = 'remove'/);
	fake.children[2].emitClose(0);
	await removed;
	assert.match(ctx.notices.at(-1)!.message, /identity removed/);
	assert.deepEqual(restored.wakes, { sendMessage: 0, sendUserMessage: 0, input: 0 });
});

test("cancelled setup, noninteractive commands and corrupt preferences never silently opt in", async t => {
	const { h, ctx, fake, desktopFile, run, command } = profile(t);
	await h.fire("session_start", {}, ctx.value);
	await command.handler("desktop on", { ...ctx.value, mode: "rpc" });
	assert.equal(fake.calls.length, 0);
	const install = run("on");
	await h.fire("session_tree", {}, ctx.value);
	fake.children[0].emitClose(0);
	await install;
	assert.equal(existsSync(desktopFile), false);
	assert.equal(ctx.inputListeners.size, 0);
	writeFileSync(desktopFile, "{bad");
	await run("on");
	assert.equal(fake.calls.length, 1);
	assert.equal(readFileSync(desktopFile, "utf8"), "{bad");
	assert.match(ctx.notices.at(-1)!.message, /activity.json/);
});

test("input notification is generic, and cancelling an agent is not successful completion", async t => {
	const { h, ctx, fake, desktopFile } = profile(t);
	h.flagOverrides.set("activity-desktop", true);
	await h.fire("session_start", {}, ctx.value);
	ctx.terminalInput("\x1b[O");
	await h.fire("agent_start", {}, ctx.value);
	await h.fire("ui_prompt_start", { kind: "confirm", title: "never show this question" }, ctx.value);
	await delay(15);
	assert.equal(fake.calls.length, 1);
	const script = decode(fake.calls[0].args);
	assert.match(script, /Waiting for your input/);
	assert.doesNotMatch(script, /never show this question/);
	fake.children[0].emitClose(0);
	await h.fire("agent_settled", { aborted: true }, ctx.value);
	assert.equal(fake.calls.length, 1);
	assert.equal(existsSync(desktopFile), false);
});

async function enabled(t: TestContext) {
	let clock = 0;
	const p = profile(t, () => clock);
	p.h.flagOverrides.set("activity-desktop", true);
	const ctx = p.ctx.value;
	const fire = (type: string, event = {}) => p.h.fire(type, event, ctx);
	await fire("session_start");
	t.after(() => fire("session_shutdown"));
	const set = async (key: string, value: string) => {
		const prefs = settingsProviders(p.h.pi).find(s => s.id === "activity")!;
		const command = ctx as ExtensionCommandContext;
		const items = await prefs.items(command);
		await items.find(item => item.key === key)!.apply(value, command);
	};
	const messages = () => p.fake.calls.map(call => decode(call.args).match(/\$message = '([^']+)'/)?.[1]);
	return { ...p, fire, set, messages, advance: (ms: number) => { clock += ms; } };
}

test("only the main run's final settlement can announce completion, including across retries", async t => {
	const { h, ctx, fire, advance, messages, set } = await enabled(t);
	ctx.terminalInput("\x1b[O");
	await fire("agent_start");
	const sources = ["jobs", "tasks", "swarm", "subagents", "loop", "goal", "plan"];
	for (const source of sources) {
		publishActivity(h.pi, { source, id: "1", label: "Private", state: source === "tasks" ? "pending" : "running" });
	}
	advance(29_999);
	await fire("agent_settled", { aborted: false });
	assert.deepEqual(messages(), []);
	await fire("agent_start");
	advance(20_000);
	for (const source of sources) publishActivity(h.pi, { source, id: "1", label: "Private", state: "done" });
	assert.equal((await h.call("activity_list", { source: "jobs" })).entries[0].state, "done");
	await fire("message_end", { message: { role: "assistant", stopReason: "error" } });
	await fire("agent_end");
	await fire("agent_start");
	advance(10_000);
	await fire("message_end", { message: { role: "assistant", stopReason: "stop" } });
	assert.deepEqual(messages(), []);
	await fire("agent_settled", { aborted: false });
	await fire("agent_settled", { aborted: false });
	assert.deepEqual(messages(), [DESKTOP_MESSAGES.finished]);
	await fire("agent_start");
	advance(45_000);
	await fire("agent_settled", { aborted: true });
	await fire("agent_start");
	advance(45_000);
	await fire("session_tree", { oldLeafId: "a", newLeafId: "b" });
	await fire("agent_settled", { aborted: false });
	await fire("agent_start");
	advance(45_000);
	await fire("message_end", { message: { role: "assistant", stopReason: "aborted" } });
	await fire("agent_settled", { aborted: false });
	await set("completion", "Off");
	await fire("agent_start");
	advance(45_000);
	await fire("agent_settled", { aborted: false });
	assert.deepEqual(messages(), [DESKTOP_MESSAGES.finished]);
});

test("internal errors stay local; a mixed batch still asks for input, not a failure banner", async t => {
	const { h, ctx, fire, messages, fake, set } = await enabled(t);
	ctx.terminalInput("\x1b[O");
	const fail = (source: string, id: string) => publishActivity(h.pi, { source, id, label: "Private", state: "failed" });
	for (const source of ["jobs", "swarm", "subagents", "goal"]) fail(source, "bad");
	publishActivity(h.pi, { source: "goal", id: "checks", label: "Check", state: "waiting" });
	await delay(20);
	assert.deepEqual(messages(), []);
	assert.equal(ctx.notices[0].type, "error");
	assert.equal((await h.call("activity_list", { source: "jobs" })).entries[0].state, "failed");
	fail("jobs", "next");
	publishActivity(h.pi, { source: "ui", id: "question", label: "Sensitive", detail: "private input", state: "waiting" });
	await delay(20);
	assert.equal(ctx.notices[1].type, "error");
	assert.deepEqual(messages(), [DESKTOP_MESSAGES.attention]);
	assert.doesNotMatch(decode(fake.calls[0].args), /Sensitive|private input|Private/);
	publishActivity(h.pi, { source: "ui", id: "question", label: "Renamed", state: "waiting" });
	await delay(20);
	assert.equal(fake.calls.length, 1);
	await set("failures", "Off");
	await fire("agent_start");
	await fire("message_end", { message: { role: "assistant", stopReason: "error" } });
	await fire("agent_end");
	assert.equal(fake.calls.length, 1);
	await fire("agent_settled", { aborted: false });
	await delay(20);
	assert.deepEqual(messages(), [DESKTOP_MESSAGES.attention, DESKTOP_MESSAGES.failed]);
});

test("quick resolutions, passive panels and internal waits are quiet; approval replaces a competing completion", async t => {
	const { h, ctx, fire, messages, advance, set } = await enabled(t);
	ctx.terminalInput("\x1b[O");
	await fire("agent_start");
	await fire("ui_prompt_start", { kind: "custom" });
	await fire("ui_prompt_start", { kind: "confirm" });
	await fire("ui_prompt_end", { kind: "confirm" });
	const state = (source: string, id: string, state: "waiting" | "removed") =>
		publishActivity(h.pi, { source, id, state, label: "Review" });
	state("tasks", "t1", "waiting");
	state("swarm", "s1", "waiting");
	await delay(20);
	assert.deepEqual(messages(), []);
	state("plan", "current", "waiting");
	await delay(20);
	state("plan", "current", "removed");
	advance(40_000);
	state("goal", "current", "waiting");
	await fire("agent_settled", { aborted: false });
	await delay(20);
	assert.deepEqual(messages(), [DESKTOP_MESSAGES.attention, DESKTOP_MESSAGES.attention]);
	// A still-open goal from that request must not silence an unrelated reply.
	await fire("agent_start");
	advance(30_000);
	await fire("agent_settled", { aborted: false });
	assert.equal(messages().at(-1), DESKTOP_MESSAGES.finished);
	await set("waiting", "Off");
	state("ui", "question", "waiting");
	await delay(20);
	assert.equal(messages().length, 3);
});

test("foreground suppresses desktop only; explicit tab blur wins over window heuristics", async t => {
	const { ctx, fire, fake, set } = await enabled(t);
	await fire("agent_start");
	const ask = async () => {
		await fire("ui_prompt_start", { kind: "confirm" });
		await delay(20);
		await fire("ui_prompt_end", { kind: "confirm" });
	};
	await ask();
	const unknown = decode(fake.calls[0].args);
	assert.match(unknown, /\$allowFocused = \$false/);
	assert.doesNotMatch(unknown, /TerminalInFront|code - insiders/);
	assert.match(unknown, /\$clickable -and \[PiWindow\]::InFront\(\)/);
	ctx.terminalInput("\x1b[I");
	await ask();
	assert.equal(ctx.notices.length, 2);
	assert.equal(fake.calls.length, 1);
	ctx.terminalInput("\x1b[O");
	await ask();
	assert.match(decode(fake.calls[1].args), /\$allowFocused = \$true/);
	ctx.terminalInput("\x1b[I");
	await set("unfocused", "Off");
	await ask();
	assert.match(decode(fake.calls[2].args), /\$allowFocused = \$true/);
});

test("only explicit watch hits request a private job banner; no repeat on exit or cancellation", async t => {
	const { h, ctx, fake, desktopFile, set, messages } = await enabled(t);
	const manager = new JobManager();
	t.after(() => manager.reset("shutdown"));
	await set("completion", "Off");
	ctx.terminalInput("\x1b[O");
	const command = (args: string) => watchCommand(h.pi, manager, ctx.value as ExtensionCommandContext, args);
	async function job(script: string, rule: string, timeout?: number) {
		const { id } = manager.start(script, dirname(desktopFile), undefined, timeout);
		await command(`watch ${id} ${rule}`);
		assert.ok(await manager.waitForSettle(id, 5000));
	}

	await job("true", "failure");
	await job("true", "match NEVER");
	const cancelled = manager.start("true", dirname(desktopFile));
	await command("watch " + cancelled.id);
	await command("unwatch " + cancelled.id);
	assert.ok(await manager.waitForSettle(cancelled.id, 5000));
	publishActivity(h.pi, { source: "jobs", id: "ordinary", state: "failed", label: "Not a watch", notified: true });
	assert.deepEqual(messages(), []);

	await job("true", "exit");
	await job("exit 7", "failure");
	await job("sleep 5", "exit", 50);
	await job("printf 'PRIVATE PRIVATE'; exit 2", "match PRIVATE");
	assert.deepEqual(messages(), ["Watched job finished", "Watched job failed", "Watched job timed out", "Watched output matched"]);
	for (const [i, call] of fake.calls.entries()) {
		assert.doesNotMatch(decode(call.args), /PRIVATE|printf|exit 7/);
		fake.children[i].emitClose(0);
	}
	assert.deepEqual(h.wakes, { sendMessage: 0, sendUserMessage: 0, input: 0 });
	await set("content", "Generic");
	await job("true", "exit");
	assert.equal(messages().at(-1), "Pi update");
	ctx.terminalInput("\x1b[I");
	await job("true", "exit");
	assert.equal(fake.calls.length, 5);
	assert.match(ctx.notices.at(-1)!.message, /Job j\d+: done/);
});

test("desktop opt-in falls back to the terminal bell on unavailable or failed delivery and cancels on shutdown", async t => {
	noWorker(t);
	const unavailableFake = fakeSpawn();
	const writes: string[] = [];
	const h = host({
		notifyDelayMs: 5,
		write: data => { writes.push(data); },
		desktop: { platform: "linux", wsl: false, spawn: unavailableFake.spawn },
	});
	h.flagOverrides.set("activity-desktop", true);
	const ctx = context();
	await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx.value);
	assert.equal(ctx.terminalInput("\x1b[O"), true);
	publishActivity(h.pi, { source: "ui", id: "question", label: "Need", state: "waiting" });
	await delay(20);
	assert.equal(ctx.notices.length, 1);
	assert.equal(unavailableFake.calls.length, 0);
	assert.equal(writes.filter(data => data === "\x07").length, 1);
	// Focused again: no desktop attempt and no fallback bell.
	assert.equal(ctx.terminalInput("\x1b[I"), true);
	publishActivity(h.pi, { source: "plan", id: "current", label: "Need", state: "waiting" });
	await delay(20);
	assert.equal(writes.filter(data => data === "\x07").length, 1);

	const failedFake = fakeSpawn();
	const writes2: string[] = [];
	const h2 = host({
		notifyDelayMs: 5,
		write: data => { writes2.push(data); },
		desktop: { wsl: true, executable: "/trusted/powershell.exe", spawn: failedFake.spawn },
	});
	h2.flagOverrides.set("activity-desktop", true);
	const ctx2 = context();
	await h2.fire("session_start", { type: "session_start", reason: "startup" }, ctx2.value);
	assert.equal(ctx2.terminalInput("\x1b[O"), true);
	publishActivity(h2.pi, { source: "ui", id: "question", label: "Need", state: "waiting" });
	await delay(20);
	assert.equal(failedFake.calls.length, 1);
	failedFake.children[0].emitClose(1);
	await delay(1);
	assert.equal(writes2.filter(data => data === "\x07").length, 1);

	publishActivity(h2.pi, { source: "plan", id: "current", label: "Need", state: "waiting" });
	await delay(20);
	assert.equal(failedFake.calls.length, 2);
	await h2.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx2.value);
	assert.equal(failedFake.children[1].killed, 1);
	await delay(5);
	assert.equal(writes2.filter(data => data === "\x07").length, 1);
	assert.ok(writes2.includes("\x1b[?1004l"));
});
