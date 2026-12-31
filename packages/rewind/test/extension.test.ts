import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { harness } from "./helpers.ts";

test("capture is off by default, requires trust, registers no tools and stops on off", async t => {
	const h = harness(t, { trusted: false });
	writeFileSync(join(h.dir, "a.txt"), "a\n");
	assert.equal(h.tools.size, 0);

	assert.equal(h.handlers.has("turn_end"), false);
	await h.edit("a.txt", "a", "b", { turn: 1 });
	await h.run("on");
	assert.match(h.notices.at(-1)!.text, /Trust this project/);
	assert.equal(h.statuses.get("rewind"), undefined);

	h.setTrusted(true);
	await h.run("on");
	assert.match(h.notices.at(-1)!.text, /^Rewind on/);
	assert.equal(h.handlers.get("turn_end")?.length, 1);
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 0");

	await h.edit("a.txt", "b", "c", { turn: 2 });
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 1");
	await h.run("list");
	assert.match(h.notices.at(-1)!.text, /Rewind is on · memory only · 1 tracked change/);
	assert.match(h.notices.at(-1)!.text, /a\.txt/);

	await h.run("off");
	assert.equal(h.statuses.get("rewind"), undefined);
	assert.match(h.notices.at(-1)!.text, /existing change remain available/);
	assert.equal(h.handlers.get("turn_end")?.length, 0);
	await h.edit("a.txt", "c", "d", { turn: 3 });
	await h.run("list");
	assert.match(h.notices.at(-1)!.text, /Rewind is off · 1 earlier change available for review/);
	assert.equal(h.tools.size, 0);
});

test("capture combines same-file edits per turn, keeps separate files and skips failures and non-edit tools", async t => {
	const h = harness(t);
	writeFileSync(join(h.dir, "a.txt"), "alpha\n");
	writeFileSync(join(h.dir, "b.txt"), "beta\n");
	writeFileSync(join(h.dir, "shell.txt"), "shell\n");
	await h.run("on");

	await h.turn(1, async () => {
		const first = await h.beginTool("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "one" }] });
		const second = await h.beginTool("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] });
		writeFileSync(join(h.dir, "a.txt"), "alpha-one\n");
		await h.finishTool(first);
		writeFileSync(join(h.dir, "a.txt"), "alpha-two\n");
		await h.finishTool(second);

		await h.edit("b.txt", "beta", "beta-edited");
		await h.edit("b.txt", "beta", "missing", { fail: true });

		const shellCall = await h.beginTool("bash" as any, { command: "printf shell > shell.txt", path: "shell.txt" });
		writeFileSync(join(h.dir, "shell.txt"), "shell changed\n");
		await h.finishTool(shellCall as any);
		await h.emit("tool_result", {
			type: "tool_result", toolCallId: shellCall.toolCallId, toolName: "bash",
			input: shellCall.input, content: [], details: undefined, isError: false,
		});

		await h.write("created.txt", "new file\n");
	});
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 3");
	await h.run("list");
	const lines = h.notices.at(-1)!.text.split("\n");
	assert.match(lines[0], /3 tracked changes/);
	assert.match(lines[1], /#3.*write.*created\.txt.*review only/);
	assert.match(lines[2], /#2.*edit.*b\.txt.*restorable/);
	assert.match(lines[3], /#1.*edit.*a\.txt.*restorable/);

	h.setConfirm(true);
	const opened = h.run("");
	await h.flush();
	assert.match(h.draw(), /Rewind · on · 3 changes/);
	h.key("\r");
	assert.match(h.draw(), /#3 · created\.txt/);
	h.key("\x1b");
	h.key("\x1b[H");
	assert.match(h.draw(), /#3/);
	h.key("q");
	await opened;

	await h.write("b.txt", "beta-written\n", { turn: 2 });
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 4");
	await h.run("list");
	assert.match(h.notices.at(-1)!.text.split("\n")[1], /#4.*write.*b\.txt.*restorable/);
});

test("TUI preview and confirmed restore replaces text only when it still matches, with a backup", async t => {
	const h = harness(t);
	const file = join(h.dir, "a.txt");
	writeFileSync(file, "one\n");
	await h.run("on");
	await h.edit("a.txt", "one", "two", { turn: 1 });

	const opened = h.run("");
	await h.flush();
	assert.match(h.draw(), /Rewind · on · 1 change/);
	assert.match(h.draw(), /a\.txt/);
	assert.match(h.draw(), /restorable/);
	h.key("\r");
	assert.match(h.draw(), /Restore requires the current file text to equal this recorded result/);
	assert.match(h.draw(), /\+1 two/);
	h.setConfirm(true);
	h.key("r");
	await opened;

	assert.equal(readFileSync(file, "utf8"), "one\n");
	const notice = h.notices.at(-1)!.text;
	assert.match(notice, /Restored a\.txt from checkpoint #1/);
	const backup = notice.match(/Backup of the previous contents: (.+)$/)?.[1];
	assert.ok(backup);
	t.after(() => rmSync(dirname(backup), { recursive: true, force: true }));
	assert.equal(readFileSync(backup, "utf8"), "two\n");
	assert.equal(h.confirms.length, 1);
	assert.match(h.confirms[0].title, /Restore a\.txt\?/);
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 0");
});

test("changed files refuse restoration even after confirmation, and created files are never deleted", async t => {
	const h = harness(t);
	const file = join(h.dir, "b.txt");
	writeFileSync(file, "base\n");
	await h.run("on");
	await h.edit("b.txt", "base", "post", { turn: 1 });
	writeFileSync(file, "external\n");

	const opened = h.run("");
	await h.flush();
	h.key("\r");
	h.setConfirm(async () => {
		writeFileSync(file, "after-confirm\n");
		return true;
	});
	h.key("r");
	await opened;
	assert.equal(readFileSync(file, "utf8"), "after-confirm\n");
	assert.match(h.notices.at(-1)!.text, /Restore refused: File changed since this edit/);
	assert.equal(h.confirms.length, 1);
	assert.doesNotMatch(h.notices.at(-1)!.text, /Backup/);

	await h.write("new.txt", "new\n", { turn: 2 });
	const createdOpened = h.run("");
	await h.flush();
	assert.match(h.draw(), /new\.txt/);
	h.key("\r");
	assert.match(h.draw(), /Review only: this change created the file/);
	h.key("r");
	assert.match(h.draw(), /Review only: rewind never deletes created files/);
	assert.equal(h.confirms.length, 1);
	h.key("\x1b");
	h.key("q");
	await createdOpened;
	assert.equal(readFileSync(join(h.dir, "new.txt"), "utf8"), "new\n");
});

test("export saves the recorded pre-edit text without touching the current file", async t => {
	const h = harness(t);
	const file = join(h.dir, "d.txt");
	writeFileSync(file, "original\n");
	await h.run("on");
	await h.edit("d.txt", "original", "edited", { turn: 1 });
	writeFileSync(file, "changed elsewhere\n");
	const opened = h.run("");
	await h.flush();
	h.key("\r");
	h.key("e");
	await opened;
	const notice = h.notices.at(-1)!.text;
	const path = notice.match(/^Exported recorded pre-edit contents of d\.txt to (.+)\. Original file untouched\.$/)?.[1];
	assert.ok(path, notice);
	t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
	assert.equal(readFileSync(path, "utf8"), "original\n");
	assert.equal(readFileSync(file, "utf8"), "changed elsewhere\n");
});

test("an aborted confirmation cannot restore even if the host later resolves true", async t => {
	const h = harness(t);
	const file = join(h.dir, "abort.txt");
	writeFileSync(file, "A");
	await h.run("on");
	await h.edit("abort.txt", "A", "B", { turn: 1 });
	const abort = new AbortController();
	h.ctx.signal = abort.signal;
	const preview = h.run("");
	await h.flush();
	h.key("\r");
	h.setConfirm(() => { abort.abort(); return true; });
	h.key("r");
	await preview;
	assert.equal(h.confirms.length, 1);
	assert.equal(readFileSync(file, "utf8"), "B");
	assert.equal(h.statuses.get("rewind"), "Rewind: on · 1");
});

test("restore guards idle state and session replacement, and shutdown drops in-flight captures", async t => {
	const h = harness(t);
	writeFileSync(join(h.dir, "g.txt"), "before\n");
	await h.run("on");
	await h.edit("g.txt", "before", "after", { turn: 1 });

	h.setIdle(false);
	const opened = h.run("");
	await h.flush();
	h.key("\r");
	h.key("r");
	await opened;
	assert.match(h.notices.at(-1)!.text, /Wait until Pi is idle/);
	assert.equal(h.confirms.length, 0);
	assert.equal(readFileSync(join(h.dir, "g.txt"), "utf8"), "after\n");

	h.setIdle(true);
	const second = h.run("");
	await h.flush();
	h.key("\r");
	h.setConfirm(async () => {
		await h.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
		return true;
	});
	h.key("r");
	await second;
	assert.match(h.notices.at(-1)!.text, /Checkpoint changed; refusing to restore/);
	assert.equal(readFileSync(join(h.dir, "g.txt"), "utf8"), "after\n");
	assert.equal(h.statuses.get("rewind"), undefined);

	await h.run("on");
	const inflight = await h.beginTool("edit", { path: "g.txt", edits: [{ oldText: "after", newText: "pending" }] });
	writeFileSync(join(h.dir, "g.txt"), "pending\n");
	await h.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
	await h.finishTool(inflight);
	await h.run("list");
	assert.match(h.notices.at(-1)!.text, /Rewind is off · no checkpoints/);
});

test("activity last preview handles an empty history without crashing", async t => {
	const h = harness(t);
	await h.run("on");
	const opened = h.panel("edits", "last");
	await h.flush();
	assert.match(h.draw(), /Last captured turn · 0 changes/);
	assert.match(h.draw(), /No tracked changes yet/);
	h.key("q");
	await opened;
});

test("unsafe paths, binary content and revoked trust are not captured", async t => {
	const h = harness(t);
	await h.run("on");
	writeFileSync(join(h.dir, ".env"), "SECRET=x\n");
	mkdirSync(join(h.dir, ".git"), { recursive: true });
	writeFileSync(join(h.dir, ".git", "config"), "[core]\n");
	writeFileSync(join(h.dir, "big.txt"), "x".repeat(256 * 1024 + 1));
	writeFileSync(join(h.dir, "target.txt"), "same\n");
	symlinkSync(join(h.dir, "target.txt"), join(h.dir, "link.txt"));

	await h.write(".env", "SECRET=y\n", { turn: 1 });
	await h.edit(".git/config", "[core]", "[other]", { turn: 1 });
	await h.write("big.txt", "still big", { turn: 1 });
	await h.edit("link.txt", "same", "else", { turn: 1 });
	await h.run("list");
	assert.match(h.notices.at(-1)!.text, /Rewind is on · memory only · 0 tracked changes/);

	h.setTrusted(false);
	await h.emit("turn_start", { type: "turn_start", turnIndex: 2, timestamp: 2 });
	assert.equal(h.statuses.get("rewind"), undefined);
	writeFileSync(join(h.dir, "normal.txt"), "normal\n");
	await h.edit("normal.txt", "normal", "changed");
	await h.run("list");
	assert.match(h.notices.at(-1)!.text, /Rewind is off · no checkpoints/);
});
