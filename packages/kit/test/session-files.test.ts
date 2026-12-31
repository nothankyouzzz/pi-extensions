import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { open, readFile } from "node:fs/promises";
import { sessionFiles, readJsonlRange, publishPrivateCopy } from "../src/session-files.ts";

test("range cuts preserve complete lines, Unicode and exact offsets; copies never overwrite", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-range-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const path = join(root, "file");
	writeFileSync(path, "head\r\nα\nlast");
	const rows: [string, number][] = [];
	const visit = (line: string, next: number) => { rows.push([line, next]); };
	await readJsonlRange(path, visit, { maxBytes: 9, maxLineBytes: 10 });
	assert.deepEqual(rows.splice(0), [["α", 9], ["last", 13]]);
	await readJsonlRange(path, visit, { maxBytes: 8, maxLineBytes: 10, from: "head" });
	assert.deepEqual(rows, [["head", 6]]);
	await assert.rejects(readJsonlRange(path, visit, { maxBytes: 13, maxLineBytes: 2, strict: true }), /exceeds/);
	const handle = await open(path, "r");
	try {
		const copy = join(root, "copy.jsonl");
		const discard = await publishPrivateCopy(handle, copy, {}, 6, 13, new AbortController().signal);
		assert.equal(await readFile(copy, "utf8"), "{}\nα\nlast\n");
		await assert.rejects(publishPrivateCopy(handle, copy, {}, 6, 13, new AbortController().signal), { code: "EEXIST" });
		await discard();
		await assert.rejects(readFile(copy), { code: "ENOENT" });
	} finally { await handle.close(); }
});

test("bounded header discovery: one folder vs all, exact cwd, huge files and invalid headers", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-headers-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const project = join(root, "first");
	mkdirSync(project);
	for (let i = 0; i < 10; i++) {
		const path = join(project, i + ".jsonl");
		writeFileSync(path, JSON.stringify({ type: "session", id: String(i), cwd: i === 9 ? root : project }) + "\n");
		if (i === 8) truncateSync(path, 256 * 1024 * 1024);
		utimesSync(path, i + 1, i + 1);
	}
	writeFileSync(join(project, "bad.jsonl"), "{".repeat(20000));
	if (process.platform !== "win32") symlinkSync(join(project, "8.jsonl"), join(project, "a.jsonl"));
	assert.deepEqual((await sessionFiles(project, 2, { cwd: project })).map(x => x.id), ["8", "7"]);
	assert.deepEqual((await sessionFiles(root, 2, { projectFolders: true })).map(x => x.id), ["9", "8"]);
	assert.deepEqual(await sessionFiles(join(root, "unknown"), 2), []);
	await assert.rejects(sessionFiles(project, 3, { signal: AbortSignal.abort() }), { name: "AbortError" });
});
