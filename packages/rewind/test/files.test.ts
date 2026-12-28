import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	MAX_FILE_BYTES, RewindFileError, isSensitivePath, readTrackedFile, resolveTrackedPath,
	writeTempCopy, writeTrackedFile,
} from "../src/files.ts";
import { tempWorkspace } from "./helpers.ts";

test("path policy rejects outside, git, sensitive, symlink, hardlink and binary or large files", async t => {
	const dir = tempWorkspace(t);
	const outside = tempWorkspace(t);
	mkdirSync(join(dir, "sub"), { recursive: true });
	mkdirSync(join(dir, ".git"), { recursive: true });
	writeFileSync(join(dir, "ok.txt"), "hello\r\nworld\r\n");
	writeFileSync(join(dir, "sub", "note.txt"), "nested\n");
	writeFileSync(join(dir, ".git", "config"), "[core]\n");
	writeFileSync(join(dir, ".env"), "TOKEN=secret\n");
	writeFileSync(join(dir, "key.pem"), "not a real key\n");
	writeFileSync(join(dir, "credentials.json"), "{}\n");
	writeFileSync(join(outside, "outside.txt"), "outside\n");
	writeFileSync(join(outside, "link.txt"), "same target\n");
	writeFileSync(join(dir, "big.txt"), "a".repeat(MAX_FILE_BYTES + 1));
	writeFileSync(join(dir, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
	writeFileSync(join(dir, "invalid.txt"), Buffer.from([0xff, 0xfe]));
	symlinkSync(join(outside, "link.txt"), join(dir, "link.txt"));
	symlinkSync(outside, join(dir, "linked"));
	writeFileSync(join(dir, "hard.txt"), "hard\n");
	linkSync(join(dir, "hard.txt"), join(dir, "hard-2.txt"));

	const ok = await resolveTrackedPath(dir, "ok.txt");
	assert.equal(ok.rel, "ok.txt");
	assert.equal(ok.abs, join(dir, "ok.txt"));
	const read = await readTrackedFile(ok);
	assert.deepEqual(read.exists ? { text: read.text, bytes: read.bytes } : null, { text: "hello\r\nworld\r\n", bytes: 14 });

	const nested = await resolveTrackedPath(dir, join(dir, "sub", "note.txt"));
	assert.equal(nested.rel, "sub/note.txt");

	for (const path of ["../outside.txt", join(outside, "outside.txt"), ".git/config", "sub/../.git/config", ".env", "sub/secret.txt", "key.pem", "credentials.json"]) {
		await assert.rejects(resolveTrackedPath(dir, path), RewindFileError, path);
	}
	assert.equal(isSensitivePath("src/secrets.ts"), true);
	assert.equal(isSensitivePath("id_ed25519"), true);
	assert.equal(isSensitivePath("src/normal.ts"), false);

	await assert.rejects(resolveTrackedPath(dir, "."));
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "link.txt")), /symbolic/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "linked/anything.txt")), /symbolic/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "hard.txt")), /hard links/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "big.txt")), /larger/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "binary.bin")), /binary/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "invalid.txt")), /binary/);
	await assert.rejects(readTrackedFile(await resolveTrackedPath(dir, "sub")), /regular file/);

	const missing = await readTrackedFile(await resolveTrackedPath(dir, "missing/file.txt"));
	assert.deepEqual(missing, { exists: false });
});

test("BOM and CRLF text round-trip, and temporary copies stay outside the workspace", async t => {
	const dir = tempWorkspace(t);
	const text = "\uFEFFfirst\r\nsecond\r\n";
	writeFileSync(join(dir, "bom.txt"), text);
	const path = await resolveTrackedPath(dir, "bom.txt");
	const read = await readTrackedFile(path);
	assert.equal(read.exists && read.text, text);

	const copy = await writeTempCopy(text, "pi-rewind-test-copy-");
	t.after(() => rmSync(dirname(copy), { recursive: true, force: true }));
	assert.equal(readFileSync(copy, "utf8"), text);
	assert.equal(statSync(copy).mode & 0o777, 0o600);
	assert.notEqual(dirname(copy), dir);
});

test("restoring helper writes atomically with permissions and refuses changed input", async t => {
	const dir = tempWorkspace(t);
	const file = join(dir, "mode.txt");
	writeFileSync(file, "before\n");
	chmodSync(file, 0o640);
	const path = await resolveTrackedPath(dir, "mode.txt");
	const before = await readTrackedFile(path);
	assert.ok(before.exists);
	writeFileSync(file, "after\n");
	const after = await readTrackedFile(path);
	assert.ok(after.exists);
	writeFileSync(file, "sneaky\n");
	await assert.rejects(writeTrackedFile(path, "before\n", after), /changed/);
	assert.equal(readFileSync(file, "utf8"), "sneaky\n");

	writeFileSync(file, "after\n");
	const current = await readTrackedFile(path);
	assert.ok(current.exists);
	if (process.platform !== "win32") {
		chmodSync(file, 0o600);
		await assert.rejects(writeTrackedFile(path, "before\n", current), /changed/);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		chmodSync(file, 0o640);
	}
	await writeTrackedFile(path, "before\n", current);
	assert.equal(readFileSync(file, "utf8"), "before\n");
	assert.equal(statSync(file).mode & 0o777, 0o640);
	assert.deepEqual(readdirSync(dir).filter(name => name.includes(".tmp")), []);
});
