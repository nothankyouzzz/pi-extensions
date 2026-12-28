import assert from "node:assert/strict";
import { linkSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { CheckpointBook } from "../src/checkpoints.ts";
import { MAX_HISTORY_BYTES, MAX_HISTORY_RECORDS } from "../src/files.ts";
import { tempWorkspace } from "./helpers.ts";

function host(cwd: string) {
	return { cwd, isProjectTrusted: () => true };
}

async function captureEdit(book: CheckpointBook, cwd: string, turn: number, rel: string, oldText: string, newText: string) {
	const file = join(cwd, rel);
	await book.beginTurn(turn);
	await book.toolCall(`edit-${turn}-${rel}`, "edit", { path: rel, edits: [{ oldText, newText }] }, host(cwd));
	const current = readFileSync(file, "utf8");
	assert.ok(current.includes(oldText));
	writeFileSync(file, current.replace(oldText, newText));
	const change = await book.toolResult(`edit-${turn}-${rel}`, false, host(cwd));
	book.endTurn(turn);
	assert.ok(change);
	return change;
}

test("history is bounded by record count and bytes, newest first", async t => {
	const cwd = tempWorkspace(t);
	const book = new CheckpointBook();
	await book.enable(cwd);
	writeFileSync(join(cwd, "count.txt"), "0");
	for (let turn = 1; turn <= MAX_HISTORY_RECORDS + 3; turn++) {
		await captureEdit(book, cwd, turn, "count.txt", String(turn - 1), String(turn));
	}
	let list = book.list();
	assert.equal(list.length, MAX_HISTORY_RECORDS);
	assert.equal(list[0].after, String(MAX_HISTORY_RECORDS + 3));
	assert.equal(list.at(-1)?.turn, 4);

	const big = join(cwd, "big.txt");
	const book2 = new CheckpointBook();
	await book2.enable(cwd);
	for (let turn = 1; turn <= 5; turn++) {
		writeFileSync(big, (turn % 2 ? "a" : "b").repeat(240_000));
		await book2.beginTurn(turn);
		await book2.toolCall(`big-${turn}`, "edit", { path: "big.txt", edits: [] }, host(cwd));
		writeFileSync(big, (turn % 2 ? "b" : "a").repeat(240_000));
		assert.ok(await book2.toolResult(`big-${turn}`, false, host(cwd)));
		book2.endTurn(turn);
	}
	const bounded = book2.list();
	assert.ok(bounded.length < 5);
	assert.ok(bounded.reduce((total, change) => total + change.bytes, 0) <= MAX_HISTORY_BYTES);
});

test("single-edit restores chain safely and created files are never deleted", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "file.txt");
	writeFileSync(file, "one\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const first = await captureEdit(book, cwd, 1, "file.txt", "one", "two");
	const second = await captureEdit(book, cwd, 2, "file.txt", "two", "three");
	assert.equal(second.before, "two\n");
	assert.equal(second.after, "three\n");

	const r2 = await book.restore(second.id, cwd);
	t.after(() => rmSync(dirname(r2.backup), { recursive: true, force: true }));
	assert.equal(readFileSync(file, "utf8"), "two\n");
	assert.equal(readFileSync(r2.backup, "utf8"), "three\n");
	assert.equal(book.get(second.id), undefined);
	assert.equal(book.list().length, 1);

	const r1 = await book.restore(first.id, cwd);
	t.after(() => rmSync(dirname(r1.backup), { recursive: true, force: true }));
	assert.equal(readFileSync(file, "utf8"), "one\n");
	assert.equal(readFileSync(r1.backup, "utf8"), "two\n");

	const createdFile = join(cwd, "new.txt");
	await book.beginTurn(3);
	await book.toolCall("write-new", "write", { path: "new.txt", content: "new\n" }, host(cwd));
	writeFileSync(createdFile, "new\n");
	const created = await book.toolResult("write-new", false, host(cwd));
	assert.ok(created);
	assert.equal(created.before, undefined);
	assert.equal(book.list()[0].id, created.id);
	await assert.rejects(book.restore(created.id, cwd), /never deletes/);
	assert.equal(readFileSync(createdFile, "utf8"), "new\n");
	await assert.rejects(book.exportChange(created.id), /no earlier content/);
});

test("restore refuses symlinks, hard links and changes made after the edit", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "file.txt");
	writeFileSync(file, "before\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const change = await captureEdit(book, cwd, 1, "file.txt", "before", "after");
	writeFileSync(file, "modified\n");
	await assert.rejects(book.restore(change.id, cwd), /changed since this edit/);
	assert.equal(readFileSync(file, "utf8"), "modified\n");

	writeFileSync(file, "after\n");
	const target = join(cwd, "target.txt");
	writeFileSync(target, "after\n");
	unlinkSync(file);
	symlinkSync(target, file);
	await assert.rejects(book.restore(change.id, cwd), /symbolic/);
	assert.equal(readFileSync(target, "utf8"), "after\n");

	unlinkSync(file);
	writeFileSync(file, "after\n");
	linkSync(file, join(cwd, "other.txt"));
	await assert.rejects(book.restore(change.id, cwd), /hard links/);
});

test("restore refuses a same-text replacement with a new file identity", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "file.txt");
	writeFileSync(file, "before\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const change = await captureEdit(book, cwd, 1, "file.txt", "before", "after");
	writeFileSync(join(cwd, "replacement.txt"), "after\n");
	renameSync(join(cwd, "replacement.txt"), file);
	await assert.rejects(book.restore(change.id, cwd), /identity changed/);
	assert.equal(readFileSync(file, "utf8"), "after\n");
	assert.ok(book.get(change.id));
});

test("restore does not refresh a checkpoint disconnected by a same-text replacement", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "file.txt");
	writeFileSync(file, "A\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const first = await captureEdit(book, cwd, 1, "file.txt", "A", "B");
	writeFileSync(join(cwd, "replacement.txt"), "B\n");
	renameSync(join(cwd, "replacement.txt"), file);
	const second = await captureEdit(book, cwd, 2, "file.txt", "B", "C");
	const r2 = await book.restore(second.id, cwd);
	t.after(() => rmSync(dirname(r2.backup), { recursive: true, force: true }));
	assert.equal(readFileSync(file, "utf8"), "B\n");
	await assert.rejects(book.restore(first.id, cwd), /identity changed/);
	assert.equal(readFileSync(file, "utf8"), "B\n");
	assert.ok(book.get(first.id));
});

test("failed restore removes its backup and keeps the checkpoint", async t => {
	const cwd = tempWorkspace(t);
	const isolatedTmp = tempWorkspace(t);
	const file = join(cwd, "file.txt");
	writeFileSync(file, "before\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const change = await captureEdit(book, cwd, 1, "file.txt", "before", "after");
	const previousTmp = process.env.TMPDIR;
	process.env.TMPDIR = isolatedTmp;
	t.after(() => {
		if (previousTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmp;
	});

	await assert.rejects(book.restore(change.id, cwd, () => {
		if (readdirSync(isolatedTmp).length > 0) throw new Error("cancelled after backup");
	}), /cancelled after backup/);
	assert.equal(readFileSync(file, "utf8"), "after\n");
	assert.deepEqual(readdirSync(isolatedTmp), []);
	assert.ok(book.get(change.id));

	const result = await book.restore(change.id, cwd);
	assert.equal(readFileSync(file, "utf8"), "before\n");
	assert.match(result.backup, new RegExp(isolatedTmp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.equal(readFileSync(result.backup, "utf8"), "after\n");
	assert.equal(readdirSync(isolatedTmp).length, 1);
});

test("shell edits are not attributed to checkpoints and block restoration", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "notes.txt");
	writeFileSync(file, "base\n");
	const book = new CheckpointBook();
	await book.enable(cwd);
	const change = await captureEdit(book, cwd, 1, "notes.txt", "base", "pi");
	writeFileSync(file, "shell\n");
	assert.equal(book.list().length, 1);
	assert.equal(book.list()[0].after, "pi\n");
	await assert.rejects(book.restore(change.id, cwd), /changed since this edit/);
	assert.equal(readFileSync(file, "utf8"), "shell\n");
});

test("a competing edit overwritten by a Pi write leaves no attributable trace", async t => {
	const cwd = tempWorkspace(t);
	const file = join(cwd, "shared.txt");
	const captureWrite = async (competing: boolean) => {
		writeFileSync(file, "base\n");
		const book = new CheckpointBook();
		await book.enable(cwd);
		await book.beginTurn(1);
		await book.toolCall("write-1", "write", { path: "shared.txt", content: "pi\n" }, host(cwd));
		if (competing) writeFileSync(file, "user\n");
		writeFileSync(file, "pi\n");
		const change = await book.toolResult("write-1", false, host(cwd));
		book.endTurn(1);
		assert.ok(change);
		return { book, change };
	};
	const direct = await captureWrite(false);
	const contended = await captureWrite(true);
	for (const field of ["turn", "tool", "path", "before", "after", "beforeLines", "afterLines", "bytes"] as const) {
		assert.deepEqual(contended.change[field], direct.change[field], field);
	}
	assert.equal(contended.change.before, "base\n");
	assert.deepEqual(contended.book.list().map(change => change.before), ["base\n"]);
	assert.ok(contended.book.list().every(change => !change.before?.includes("user") && !change.after.includes("user")));
});
