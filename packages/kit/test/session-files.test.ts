import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionFiles } from "../src/session-files.ts";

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
