import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionUIContext, type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { pinsFile } from "../src/bookmarks.ts";
import extension from "../src/index.ts";

function harness(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-cwd-pins-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const from = join(home, "one");
	const to = join(home, "二 project");
	for (const dir of [agentDir, from, to]) mkdirSync(dir);
	t.mock.property(process, "env", { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" });
	const sm = SessionManager.create(from);
	sm.appendMessage({ role: "user", timestamp: 1, content: "old history" });
	const notes: { text: string; level: string }[] = [];
	const selects: { title: string; choices: string[] }[] = [];
	const switchCalls: string[] = [];
	let selectChoice: string | undefined;
	let idle = true;
	let pending = false;
	let handler!: RegisteredCommand["handler"];
	let complete!: NonNullable<RegisteredCommand["getArgumentCompletions"]>;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi: Pick<ExtensionAPI, "on" | "registerCommand"> = {
		on(name, fn) { handlers.set(name, fn as (event: unknown, ctx: unknown) => void); return () => { handlers.delete(name); }; },
		registerCommand(name, command) {
			assert.equal(name, "cd");
			handler = command.handler;
			complete = command.getArgumentCompletions!;
		},
	};
	extension(pi as ExtensionAPI);
	const ctx = {
		cwd: from, mode: "tui", hasUI: true, sessionManager: sm,
		isIdle: () => idle, hasPendingMessages: () => pending,
		ui: {
			notify: (text: string, level: string) => notes.push({ text, level }),
			select: async (title: string, choices: string[]) => { selects.push({ title, choices }); return selectChoice; },
			input: async () => undefined,
		},
		switchSession: async (path: string) => { switchCalls.push(path); return { cancelled: true }; },
	} as unknown as ExtensionCommandContext;
	handlers.get("session_start")?.({}, ctx);
	return {
		home, agentDir, from, to, sm, ctx, notes, selects, switchCalls,
		file: pinsFile(),
		run: (args: string) => handler(args, ctx),
		complete: async (prefix: string) => await Promise.resolve(complete(prefix)),
		setSelect(value: string | undefined) { selectChoice = value; },
		setIdle(value: boolean) { idle = value; },
		setPending(value: boolean) { pending = value; },
	};
}

test("explicit pins persist canonical directories, list, replace and unpin", async t => {
	const h = harness(t);
	const realFrom = realpathSync(h.from);
	const realTo = realpathSync(h.to);
	await h.run("--pins");
	assert.match(h.notes.at(-1)!.text, /No working directory bookmarks/);
	assert.equal(existsSync(h.file), false);

	await h.run("--pin work");
	assert.match(h.notes.at(-1)!.text, /Pinned working directory work/);
	assert.equal(existsSync(h.file), true);
	assert.equal(statSync(h.file).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")), { pins: { work: realFrom } });

	await h.run('--pin target "../二 project"');
	assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")).pins.target, realTo);

	await h.run("--pins");
	const list = h.notes.at(-1)!;
	assert.equal(list.level, "info");
	assert.ok(list.text.indexOf("target") < list.text.indexOf("work"));
	assert.ok(list.text.includes(`target → ${realTo}`));
	assert.ok(list.text.includes(`work → ${realFrom}`));

	await h.run(`--pin work "${h.to}"`);
	assert.equal(JSON.parse(readFileSync(h.file, "utf8")).pins.work, realTo);
	await h.run("--unpin work");
	assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")), { pins: { target: realTo } });
	await h.run("--unpin work");
	assert.match(h.notes.at(-1)!.text, /No bookmark named work/);
	assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")), { pins: { target: realTo } });

	assert.deepEqual(await h.complete("--to tar"), [{ value: "--to target", label: "target" }]);
	assert.deepEqual(await h.complete("--unpin tar"), [{ value: "--unpin target", label: "target" }]);
	assert.equal(await h.complete("--to target"), null);
	mkdirSync(join(h.from, "child"));
	assert.deepEqual(await h.complete("chi"), [{ value: "child/", label: "child/" }]);
});

test("normal /cd and --to never create or update bookmarks automatically", async t => {
	const h = harness(t);
	await h.run(h.to);
	assert.equal(h.selects.length, 1);
	assert.equal(existsSync(h.file), false);
	await h.run(`--pin work "${h.to}"`);
	const saved = readFileSync(h.file, "utf8");
	h.setSelect("Cancel");
	await h.run("--to work");
	assert.equal(h.selects.length, 2);
	assert.equal(h.switchCalls.length, 0);
	assert.equal(readFileSync(h.file, "utf8"), saved);
});

test("--to uses normal validation, busy guard and confirmation choices", async t => {
	const h = harness(t);
	await h.run('--pin target "../二 project"');
	const realTo = realpathSync(h.to);
	h.setSelect("Cancel");
	await h.run("--to target");
	assert.equal(h.selects.length, 1);
	assert.equal(h.selects[0].title, `Switch to ${realTo}?\nThe full session tree will be available to the new project's extensions.`);
	assert.ok(h.selects[0].choices.includes("Move · keep session ID, back up original"));
	assert.ok(h.selects[0].choices.includes("Fork · new session ID, keep both"));
	assert.ok(h.selects[0].choices.includes("Cancel"));
	assert.equal(h.switchCalls.length, 0);

	h.setIdle(false);
	await h.run("--to target");
	assert.match(h.notes.at(-1)!.text, /Wait for/);
	assert.equal(h.selects.length, 1);
	h.setIdle(true);

	h.setPending(true);
	await h.run("--to target");
	assert.match(h.notes.at(-1)!.text, /Wait for/);
	assert.equal(h.selects.length, 1);
	h.setPending(false);

	let stagedCwd: string | undefined;
	h.ctx.switchSession = async path => {
		stagedCwd = SessionManager.open(path).getCwd();
		return { cancelled: true };
	};
	const choices = h.selects[0].choices;
	h.setSelect(choices.find(choice => choice.startsWith("Move")));
	await h.run("--to target");
	assert.equal(stagedCwd, realTo);

	rmSync(h.to, { recursive: true, force: true });
	const before = h.selects.length;
	h.setSelect(undefined);
	await h.run("--to target");
	assert.equal(h.selects.length, before);
	assert.match(h.notes.at(-1)!.text, /\/cd: .*ENOENT|no such file|not found/i);
	assert.equal(h.notes.at(-1)!.level, "error");
});

test("a cwd change while the confirmation is pending cannot move the stale session", async t => {
	const h = harness(t);
	let switched = 0;
	h.ctx.switchSession = async () => { switched++; return { cancelled: true }; };
	h.ctx.ui.select = async (_title: string, choices: string[]) => {
		// Simulate Pi continuing the same session file with an overriding cwd.
		const file = h.sm.getSessionFile();
		assert.ok(file);
		h.ctx.cwd = h.to;
		h.ctx.sessionManager = SessionManager.open(file, undefined, h.to);
		return choices.find(choice => choice.startsWith("Move"));
	};
	await h.run(h.to);
	assert.equal(switched, 0);
	assert.match(h.notes.at(-1)!.text, /session changed during \/cd/);
});

test("invalid bookmark input and malformed preference files fail closed", async t => {
	const h = harness(t);
	const file = join(h.home, "not-a-directory");
	writeFileSync(file, "");
	await h.run(`--pin bad "${file}"`);
	assert.equal(h.notes.at(-1)!.level, "error");
	assert.match(h.notes.at(-1)!.text, /Not a directory/);
	assert.equal(existsSync(h.file), false);

	for (const args of ["--pins extra", "--pin", "--pin \"bad name\"", "--unpin", "--unpin missing", "--to missing"]) {
		await h.run(args);
		assert.equal(h.notes.at(-1)!.level, "error");
	}
	assert.equal(existsSync(h.file), false);

	await h.run("--pin work");
	writeFileSync(h.file, "{oops");
	await h.run("--pin other");
	assert.equal(h.notes.at(-1)!.level, "error");
	assert.equal(readFileSync(h.file, "utf8"), "{oops");
	writeFileSync(h.file, JSON.stringify({ pins: { work: "relative/path" } }));
	await h.run("--to work");
	assert.equal(h.notes.at(-1)!.level, "error");
	writeFileSync(h.file, JSON.stringify({ pins: { work: h.to } }));
	const selects = h.selects.length;
	const notes = h.notes.length;
	await h.run("--to work");
	assert.equal(h.selects.length, selects + 1);
	assert.equal(h.notes.length, notes);
});
