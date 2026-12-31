import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openWorkspace, workspaceBatch } from "../dist/workspace.js";

function project(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-git-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const state = join(home, "job data");
	t.mock.property(process, "env", {
		...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PI_WORKTREE_ROOT: state,
	});
	const root = join(home, "example");
	const cwd = join(root, "中文 project");
	mkdirSync(cwd, { recursive: true });
	const git = (where: string, ...args: string[]) => execFileSync("git", args, { cwd: where, encoding: "utf8" }).trim();
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "worker@example.invalid");
	git(root, "config", "user.name", "Test");
	writeFileSync(join(cwd, "data"), "original");
	writeFileSync(join(root, ".gitignore"), "*.secret\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "base");
	return { root, cwd, state, git };
}

test("inherit is a no-op; parallel isolated workers preserve the subdirectory and release exactly once", async t => {
	const { git, root, cwd, state } = project(t);
	assert.equal((await openWorkspace(cwd, "inherit", "self")).cwd, cwd);
	const jobs = await Promise.all(["a", "a"].map(id => openWorkspace(cwd, "branch", id)));
	assert.notEqual(jobs[0].branch, jobs[1].branch);
	for (const job of jobs) {
		assert.notEqual(job.cwd, cwd);
		assert.equal(readFileSync(join(job.cwd, "data"), "utf8"), "original");
		assert.deepEqual(await Promise.all([job.release(), job.release()]), [undefined, undefined]);
		assert.equal(existsSync(job.cwd), false);
	}
	assert.equal(git(root, "branch", "--list", "pi-worker/*"), "");
	assert.deepEqual(readdirSync(state), []);
});

test("share carries only tracked edits, including staged binary data; branch starts from HEAD", async t => {
	const { git, cwd } = project(t);
	writeFileSync(join(cwd, "data"), "edited");
	const bytes = Buffer.from([255, 0, 237]);
	writeFileSync(join(cwd, "blob"), bytes);
	git(cwd, "add", "--", "blob");
	writeFileSync(join(cwd, "token.secret"), "omit");
	writeFileSync(join(cwd, "notes"), "omit");
	const clean = await openWorkspace(cwd, "branch", "x");
	assert.equal(readFileSync(join(clean.cwd, "data"), "utf8"), "original");
	await clean.release();
	const job = await openWorkspace(cwd, "share", "../strange $id");
	assert.deepEqual(readdirSync(job.cwd).sort(), ["blob", "data"]);
	assert.deepEqual(readFileSync(join(job.cwd, "blob")), bytes);
	assert.equal(readFileSync(join(job.cwd, "data"), "utf8"), "edited");
	writeFileSync(join(job.cwd, "data"), "worker");
	assert.match((await job.release())!, /Kept/);
	assert.equal(readFileSync(join(job.cwd, "data"), "utf8"), "worker");
	assert.equal(readFileSync(join(cwd, "data"), "utf8"), "edited");
});

test("a batch pins the same tracked patch, but the next launch sees new edits", async t => {
	const { cwd } = project(t);
	const open = workspaceBatch(openWorkspace);
	writeFileSync(join(cwd, "data"), "first");
	const a = await open(cwd, "share", "a");
	writeFileSync(join(cwd, "data"), "second");
	const b = await open(cwd, "share", "b");
	const c = await workspaceBatch(openWorkspace)(cwd, "share", "c");
	assert.deepEqual([a, b, c].map(w => readFileSync(join(w.cwd, "data"), "utf8")), ["first", "first", "second"]);
	await Promise.all([a, b, c].map(w => w.release()));
});

test("release retains new commits, ignored files and untracked changes", async t => {
	const { cwd, git } = project(t);
	for (const file of ["ignored.secret", "loose", "commit"]) {
		const job = await openWorkspace(cwd, "branch", file);
		writeFileSync(join(job.cwd, file), "valuable");
		if (file === "commit") {
			git(job.cwd, "add", ".");
			git(job.cwd, "commit", "-qm", "keep this");
		}
		assert.match((await job.release())!, /Kept/);
		assert.equal(readFileSync(join(job.cwd, file), "utf8"), "valuable");
	}
});

test("a missing subdirectory fails rather than falling back to another working directory", async t => {
	const { cwd, state } = project(t);
	const dir = join(cwd, "untracked-directory");
	mkdirSync(dir);
	await assert.rejects(openWorkspace(dir, "branch", "job"));
	assert.deepEqual(readdirSync(state), []);
});
