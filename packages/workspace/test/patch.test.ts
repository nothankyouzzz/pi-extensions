import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { prepare, commit, snapshots } from "../src/extension.ts";

const guard = () => {};
async function setup(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-patch-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const paths = ["a.txt", "b.txt"];
	const put = (name: string, value: string) => writeFileSync(join(cwd, name), value);
	const read = (name: string) => readFileSync(join(cwd, name), "utf8");
	for (const path of paths) put(path, "old and oldish\n");
	const patches = (await snapshots(cwd, paths, guard)).map(item => ({ path: item.path.rel,
		version: item.version, edits: [{ oldText: "oldish", newText: "new" }] }));
	return { cwd, patches, put, read };
}

test("all exact replacements preflight against the same snapshot", async t => {
	const h = await setup(t);
	const invalid = async (texts: string[]) => prepare(h.cwd, [h.patches[0], {
		...h.patches[1], edits: texts.map(oldText => ({ oldText, newText: "xxx" })),
	}], guard);
	await assert.rejects(invalid(["old"]), /exact match/);
	await assert.rejects(invalid(["absent"]), /exact match/);
	await assert.rejects(invalid(["oldish", "ish"]), /Overlapping/);
	await assert.rejects(prepare(h.cwd, [...h.patches, h.patches[1]], guard), /Duplicate/);
	assert.equal(h.read("a.txt"), "old and oldish\n");
	const planned = await prepare(h.cwd, h.patches, guard);
	assert.equal(h.read("b.txt"), "old and oldish\n");
	const changed = await commit(planned, guard);
	assert.equal(changed.length, 2);
	assert.equal(h.read("b.txt"), "old and new\n");
	await assert.rejects(prepare(h.cwd, h.patches, guard), /Version conflict/);
});

test("intervening edit rolls back earlier writes without overwriting the external change", async t => {
	const h = await setup(t);
	const planned = await prepare(h.cwd, h.patches, guard);
	h.put("b.txt", "external");
	await assert.rejects(commit(planned, guard), /rolled back/);
	assert.equal(h.read("a.txt"), "old and oldish\n");
	assert.equal(h.read("b.txt"), "external");
});

test("report partial recovery and never clobber a later writer", async t => {
	const h = await setup(t);
	const plan = await prepare(h.cwd, h.patches, guard);
	await assert.rejects(commit(plan, () => {
		if (h.read("a.txt") === "old and new\n") {
			h.put("a.txt", "manual");
			throw new Error("cancelled");
		}
	}, guard), /Not restored; review: a.txt/);
	assert.equal(h.read("a.txt"), "manual");
	assert.equal(h.read("b.txt"), "old and oldish\n");
});

test("snapshots refuse escapes, sensitive paths, links and binary targets", async t => {
	const h = await setup(t);
	mkdirSync(join(h.cwd, "dir"));
	symlinkSync("dir", join(h.cwd, "redirect"), "dir");
	h.put("binary", "a\0b");
	for (const name of ["../elsewhere", ".env", ".git/config", "redirect/file", "binary"]) {
		await assert.rejects(snapshots(h.cwd, [name], guard));
	}
});
