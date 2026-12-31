import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Activity } from "@nothankyouzzz/pi-contracts/activity";
import { compactionGate, queryWork } from "@nothankyouzzz/pi-kit/extension";
import jobs from "../../jobs/src/index.ts";
import goal from "../src/index.ts";
import { workspace } from "../src/workspace.ts";

function fixture(t: TestContext) {
	t.mock.property(process, "env", {
		...process.env, PI_AGENT_ROLE: "", PI_SUBAGENT_ID: "", PI_SWARM_MEMBER: "",
	});
	const cwd = mkdtempSync(join(tmpdir(), "pi-verified-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const source = join(cwd, "main file.ts");
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
	git("init", "--quiet");
	writeFileSync(source, "original");
	writeFileSync(join(cwd, ".gitignore"), "out.log\n");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=pi@example.invalid", "commit", "-qm", "base");

	const bus = new EventEmitter();
	const listeners = new EventEmitter();
	const commands = new Map<string, RegisteredCommand>();
	const tools = new Map<string, ToolDefinition>();
	const activity: Activity[] = [], notices: string[] = [], confirmations: string[] = [];
	let approve = true;
	const pi = {
		on(name: string, handler: () => void) { listeners.on(name, handler); },
		events: {
			emit(channel: string, data: unknown) { bus.emit(channel, data); },
			on(channel: string, fn: () => void) { bus.on(channel, fn); return () => bus.off(channel, fn); },
		},
		registerCommand(name: string, spec: RegisteredCommand) { commands.set(name, spec); },
		registerTool(spec: ToolDefinition) { tools.set(spec.name, spec); },
	} as unknown as ExtensionAPI;
	bus.on("pi.activity.v1", event => activity.push(event));
	const ctx = {
		cwd, mode: "tui", hasUI: true, isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "one" },
		ui: {
			confirm: async (_title: string, body: string) => { confirmations.push(body); return approve; },
			notify: (text: string) => { notices.push(text); }, setStatus() {},
		},
	} as unknown as ExtensionCommandContext;
	goal(pi);
	jobs(pi);
	const emit = (name: string) => listeners.emit(name, {}, ctx);
	emit("session_start");
	t.after(() => emit("session_shutdown"));
	const command = async (args: string, name = "goal") => commands.get(name)!.handler(args, ctx);
	let cursor = 0;
	async function launch(cmd: string) {
		cursor = activity.length;
		await command("check " + cmd);
		const id = activity.slice(cursor).find(e => e.source === "jobs" && e.state === "running")?.id;
		assert.ok(id, notices.join("\n"));
		return id;
	}
	async function settled() {
		const deadline = Date.now() + 5000;
		while (!activity.slice(cursor).some(e => e.source === "goal" && e.id === "checks" && e.state !== "running")) {
			if (Date.now() > deadline) assert.fail("Check did not settle: " + notices.join("\n"));
			await sleep(10);
		}
		await command("status");
		return notices.at(-1)!;
	}
	const report = () => tools.get("goal_report")!.execute("report", {
		outcome: "done", evidence: ["Model says checks passed"], verification: "Open the panel",
	}, undefined, undefined, ctx as never);
	return { pi, cwd, source, git, command, report, launch, settled, activity, notices, confirmations, emit, consent(value: boolean) { approve = value; } };
}

test("a successful run on earlier code cannot verify a changed checkout, even with the same dirty paths", async t => {
	const h = fixture(t);
	writeFileSync(h.source, "first");
	await h.command("confirm tests");
	const cmd = "sleep 0.12; printf PRIVATE";
	const id = await h.launch(cmd);
	await assert.rejects(h.report, /not current/);
	writeFileSync(h.source, "other");
	const stale = await h.settled();
	assert.match(stale, /earlier workspace.*exit 0/);
	assert.ok(stale.includes(id) && stale.includes(cmd) && stale.includes(h.cwd));
	assert.ok(h.confirmations[0].includes(cmd));
	assert.doesNotMatch(JSON.stringify(h.activity), /PRIVATE|main file|pi-verified/);
	await assert.rejects(h.report, /not current/);
	await h.launch(cmd);
	assert.match(await h.settled(), /All approved checks passed/);
	assert.equal(((await h.report()).details as { checksPassed: boolean }).checksPassed, true);
	writeFileSync(join(h.cwd, "new.ts"), "untracked");
	await h.command("status");
	assert.match(h.notices.at(-1)!, /State: running[^]*earlier workspace/);
});

test("cancelled, failed and unavailable evidence cannot be replaced with a different passing command", async t => {
	const h = fixture(t);
	await h.command("goal");
	await h.launch("exit 4");
	assert.match(await h.settled(), /failed · exit 4/);
	await h.launch("true");
	assert.match(await h.settled(), /Checks not verified/);
	await assert.rejects(h.report, /not current/);
	const id = await h.launch("sleep 10");
	await h.command("stop " + id, "jobs");
	assert.match(await h.settled(), /stopped/);
	await assert.rejects(h.report, /not current/);
	symlinkSync(h.source, join(h.cwd, "link"));
	await h.command("check touch should-not-run");
	assert.ok(!existsSync(join(h.cwd, "should-not-run")));
	await h.command("status");
	assert.match(h.notices.at(-1)!, /unavailable/);
	await assert.rejects(h.report, /not current/);
});

test("a failed check needs attention but only in-flight work is busy", async t => {
	const h = fixture(t);
	const gate = compactionGate(h.pi);
	t.after(() => gate.dispose());
	await h.command("build");
	await h.launch("sleep .1; exit 9");
	assert.equal(gate.busy(), true);
	assert.equal(queryWork(h.pi, "goal"), true);
	assert.match(await h.settled(), /failed · exit 9/);
	assert.equal(queryWork(h.pi, "jobs"), false);
	assert.equal(queryWork(h.pi, "goal"), false);
	assert.equal(gate.busy(), false);
	await assert.rejects(h.report, /not current/);
});

test("reviewing a stale goal does not destroy its approved evidence or completion", async t => {
	const h = fixture(t);
	await h.command("build");
	await h.launch("true");
	await h.settled();
	await h.report();
	const transient = join(h.cwd, "temp");
	writeFileSync(transient, "temporary");
	await h.command("status");
	assert.match(h.notices.at(-1)!, /State: running[^]*earlier workspace/);
	rmSync(transient);
	await h.command("status");
	assert.match(h.notices.at(-1)!, /State: done[^]*All approved checks passed/);
});

test("no dispatch on decline; changing branches drops checks and late results", async t => {
	const h = fixture(t);
	await h.command("goal");
	h.consent(false);
	await h.command("check touch declined");
	assert.equal(h.confirmations.length, 1);
	assert.ok(!existsSync(join(h.cwd, "declined")));
	h.consent(true);
	await h.launch("sleep 1");
	h.emit("session_tree");
	const n = h.activity.length;
	await sleep(60);
	assert.equal(h.activity.length, n);
	await h.command("status");
	assert.match(h.notices.at(-1)!, /No active goal/);
});

test("declining a check keeps auto follow-up; an approved check starts it", async t => {
	const h = fixture(t);
	await h.command("--continue ship release");
	await h.command("status");
	assert.match(h.notices.at(-1)!, /follow-up: auto \(0\/2\)/);
	const before = h.confirmations.length;
	h.consent(false);
	await h.command("check printf declined");
	assert.equal(h.confirmations.length, before + 1);
	assert.ok(!existsSync(join(h.cwd, "declined")));
	await h.command("status");
	assert.match(h.notices.at(-1)!, /follow-up: auto \(0\/2\)/);
	h.consent(true);
	await h.launch("printf ok");
	await h.command("status");
	assert.match(h.notices.at(-1)!, /follow-up: stopped \(checking workspace\)/);
});

test("workspace fingerprints include the index, revision and untracked content, not ignored build output", async t => {
	const h = fixture(t);
	const stamp = () => workspace(h.cwd, new AbortController().signal);
	const first = await stamp();
	writeFileSync(join(h.cwd, "out.log"), "generated");
	assert.deepEqual(await stamp(), first);
	const path = join(h.cwd, "new.ts");
	writeFileSync(path, "old");
	const added = await stamp();
	assert.notEqual(added.digest, first.digest);
	writeFileSync(path, "new");
	const changed = await stamp();
	assert.notEqual(changed.digest, added.digest);
	h.git("add", ".");
	const indexed = await stamp();
	assert.notEqual(indexed.digest, changed.digest);
	assert.equal(indexed.revision, first.revision);
});
