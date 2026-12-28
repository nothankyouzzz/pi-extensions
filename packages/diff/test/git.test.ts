import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildDraftQuestion } from "../src/format.ts";
import {
	MAX_FILES, isSafeRepoPath, loadPatch, normalizeRepoPath, safeDiffText, scanChanges,
	type ChangeSnapshotOk, type Mode,
} from "../src/git.ts";

function testEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || key === "GIT_INDEX_FILE" || key === "GIT_EXTERNAL_DIFF" || key.startsWith("GIT_CONFIG_")) {
			delete env[key];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_SYSTEM = "/dev/null";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_PAGER = "cat";
	env.PAGER = "cat";
	return env;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: testEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(t: TestContext, branch = "main"): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", branch);
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	return cwd;
}

function write(cwd: string, path: string, content: string | Buffer) {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), content);
}

function commit(cwd: string, message = "commit") {
	git(cwd, "add", "-A", "--");
	git(cwd, "commit", "-q", "-m", message);
}

function okSnapshot(result: Awaited<ReturnType<typeof scanChanges>>): ChangeSnapshotOk {
	assert.equal(result.ok, true, result.ok ? "" : result.reason);
	return result as ChangeSnapshotOk;
}

function modeOf(repo: ChangeSnapshotOk, mode: Mode) {
	const value = repo.modes[mode];
	assert.equal(value.available, true, value.reason);
	return value;
}

test("working, staged and branch views report counts, scopes and untracked files", async t => {
	const cwd = makeRepo(t);
	write(cwd, "src/a.txt", "one\ntwo\nthree\n");
	write(cwd, "base.txt", "base\n");
	commit(cwd, "base");
	git(cwd, "checkout", "-q", "-b", "feature");
	write(cwd, "committed.txt", "branch line\n");
	commit(cwd, "branch change");

	write(cwd, "src/a.txt", "one\nTWO\nthree\nfour\n");
	write(cwd, "staged.txt", "new staged\n");
	git(cwd, "add", "--", "staged.txt");
	write(cwd, "later.txt", "not staged\n");
	git(cwd, "add", "--", "later.txt");
	write(cwd, "later.txt", "not staged\nand more\n");
	write(cwd, "untracked.txt", "fresh\n");
	write(cwd, "binary.bin", Buffer.from([0, 1, 2, 3]));
	git(cwd, "add", "--", "binary.bin");

	const snapshot = okSnapshot(await scanChanges(cwd));
	assert.equal(snapshot.repo.head !== null, true);

	const working = modeOf(snapshot, "working");
	assert.match(working.label, /Working tree vs HEAD/);
	assert.equal(working.untracked, 1);
	assert.equal(working.binary, 1);
	assert.equal(working.files.some(file => file.path === "untracked.txt" && file.untracked && file.status === "?"), true);
	assert.equal(working.files.some(file => file.path === "committed.txt" && file.untracked), false);
	assert.equal(working.files.find(file => file.path === "src/a.txt")?.additions, 2);
	assert.equal(working.files.find(file => file.path === "src/a.txt")?.deletions, 1);
	assert.equal(working.files.find(file => file.path === "later.txt")?.additions, 2);
	assert.equal(working.files.find(file => file.path === "binary.bin")?.binary, true);
	assert.match(working.note ?? "", /not attributed to the agent/);
	assert.equal(working.additions, 2 + 1 + 2);
	assert.equal(working.deletions, 1);

	const staged = modeOf(snapshot, "staged");
	assert.match(staged.label, /Staged vs HEAD/);
	assert.equal(staged.files.some(file => file.path === "staged.txt"), true);
	assert.equal(staged.files.some(file => file.path === "later.txt"), true);
	assert.equal(staged.files.some(file => file.path === "untracked.txt"), false);
	assert.equal(staged.files.some(file => file.path === "committed.txt"), false);
	assert.match(staged.note ?? "", /working tree changes are not included/);

	const branch = modeOf(snapshot, "branch");
	assert.equal(branch.label, "Branch vs main");
	assert.equal(branch.commits, 1);
	assert.deepEqual(branch.files.map(file => file.path), ["committed.txt"]);
	assert.match(branch.note ?? "", /Committed branch changes vs base/);

	// The working tree is compared with HEAD, not with the staged index.
	const patch = await loadPatch(snapshot.repo, "working", working.files.find(file => file.path === "src/a.txt")!);
	assert.equal(patch.ok, true);
	assert.match(patch.text, /-two/);
	assert.match(patch.text, /\+TWO/);
	assert.match(patch.text, /\+four/);
	const stagedPatch = await loadPatch(snapshot.repo, "staged", staged.files.find(file => file.path === "staged.txt")!);
	assert.equal(stagedPatch.ok, true);
	assert.match(stagedPatch.text, /\+new staged/);
});

test("unborn HEAD works against an empty tree for working, staged and untracked files", async t => {
	const cwd = makeRepo(t);
	write(cwd, "first.txt", "alpha\nbeta\n");
	git(cwd, "add", "--", "first.txt");
	write(cwd, "loose.txt", "loose\n");

	const snapshot = okSnapshot(await scanChanges(cwd));
	assert.equal(snapshot.repo.head, null);
	assert.ok(snapshot.repo.emptyTree);
	const working = modeOf(snapshot, "working");
	assert.match(working.label, /empty repository/);
	assert.deepEqual(working.files.map(file => file.path), ["first.txt", "loose.txt"]);
	assert.equal(working.files.find(file => file.path === "loose.txt")?.untracked, true);
	const staged = modeOf(snapshot, "staged");
	assert.deepEqual(staged.files.map(file => file.path), ["first.txt"]);
	const patch = await loadPatch(snapshot.repo, "working", working.files.find(file => file.path === "first.txt")!);
	assert.equal(patch.ok, true);
	assert.match(patch.text, /\+alpha/);
	const branch = snapshot.modes.branch;
	assert.equal(branch.available, false);
	assert.match(branch.reason ?? "", /No base branch found/);
});

test("weird filenames, literal pathspecs and binary/untracked patches stay exact", async t => {
	const cwd = makeRepo(t);
	const weird = 'dir/wei"rd\nname\t中文.txt';
	write(cwd, weird, "old\n");
	write(cwd, "star*file.txt", "star old\n");
	write(cwd, "starXfile.txt", "x old\n");
	write(cwd, "-lead.txt", "lead old\n");
	commit(cwd, "base");

	write(cwd, weird, "old\nnew\n");
	write(cwd, "star*file.txt", "star new\n");
	write(cwd, "starXfile.txt", "x new\n");
	write(cwd, "-lead.txt", "lead new\n");
	write(cwd, "dir/untracked\nline.txt", "untracked body\n");

	const snapshot = okSnapshot(await scanChanges(cwd));
	const working = modeOf(snapshot, "working");
	const weirdEntry = working.files.find(file => file.path === weird);
	assert.ok(weirdEntry, "weird filename is reported exactly");
	assert.equal(weirdEntry!.additions, 1);
	const untracked = working.files.find(file => file.path === "dir/untracked\nline.txt");
	assert.ok(untracked);
	assert.equal(untracked!.untracked, true);

	const starPatch = await loadPatch(snapshot.repo, "working", working.files.find(file => file.path === "star*file.txt")!);
	assert.equal(starPatch.ok, true);
	assert.match(starPatch.text, /star new/);
	assert.doesNotMatch(starPatch.text, /x new/);
	const leadPatch = await loadPatch(snapshot.repo, "working", working.files.find(file => file.path === "-lead.txt")!);
	assert.equal(leadPatch.ok, true);
	assert.match(leadPatch.text, /lead new/);
	const weirdPatch = await loadPatch(snapshot.repo, "working", weirdEntry!);
	assert.equal(weirdPatch.ok, true);
	assert.match(weirdPatch.text, /\+new/);
	const untrackedPatch = await loadPatch(snapshot.repo, "working", untracked!);
	assert.equal(untrackedPatch.ok, true);
	assert.match(untrackedPatch.text, /\+untracked body/);
});

test("binary and symlink files are shown without following arbitrary targets", async t => {
	const cwd = makeRepo(t);
	write(cwd, "committed.bin", Buffer.from([0, 1, 2, 3, 4]));
	commit(cwd, "base");
	write(cwd, "committed.bin", Buffer.from([0, 1, 9, 9, 4, 5]));
	write(cwd, "new.bin", Buffer.from([0, 0, 0, 1]));

	const snapshot = okSnapshot(await scanChanges(cwd));
	const working = modeOf(snapshot, "working");
	const committed = working.files.find(file => file.path === "committed.bin")!;
	assert.equal(committed.binary, true);
	assert.equal(committed.additions, null);
	const patch = await loadPatch(snapshot.repo, "working", committed);
	assert.equal(patch.ok, true);
	assert.match(patch.text, /Binary files/);

	// Untracked symlink: Git's --no-index prints the link target, not /etc/hostname's content.
	const outside = join(tmpdir(), `pi-diff-target-${process.pid}-${Date.now()}`);
	writeFileSync(outside, "OUTSIDE-SECRET-CONTENT\n");
	t.after(() => rmSync(outside, { force: true }));
	try {
		execFileSync("ln", ["-s", outside, join(cwd, "link.txt")]);
	} catch {
		t.skip("symlinks are unavailable on this platform");
		return;
	}
	const again = okSnapshot(await scanChanges(cwd));
	const link = modeOf(again, "working").files.find(file => file.path === "link.txt")!;
	assert.ok(link);
	const linkPatch = await loadPatch(again.repo, "working", link);
	assert.equal(linkPatch.ok, true);
	assert.doesNotMatch(linkPatch.text, /OUTSIDE-SECRET-CONTENT/);
	assert.match(linkPatch.text, /new file mode 120000/);
});

test("external diff, textconv, pager, fsmonitor and filter commands are never executed", async t => {
	const cwd = makeRepo(t);
	const marker = join(cwd, "COMMAND-RAN");
	const touch = `sh -c 'touch "${marker}"; exit 0'`;
	write(cwd, "file.txt", "old\n");
	commit(cwd, "base");
	git(cwd, "config", "diff.external", touch);
	git(cwd, "config", "diff.evil.textconv", `sh -c 'touch "${marker}"; cat "$1"'`);
	git(cwd, "config", "diff.evil.command", touch);
	git(cwd, "config", "core.pager", touch);
	git(cwd, "config", "core.fsmonitor", touch);
	git(cwd, "config", "filter.evil.clean", `sh -c 'touch "${marker}"; cat'`);
	git(cwd, "config", "filter.evil.smudge", touch);
	git(cwd, "config", "filter.evil.process", `sh -c 'touch "${marker}"; cat'`);
	write(cwd, ".gitattributes", "*.txt diff=evil filter=evil\n");
	commit(cwd, "attributes");
	write(cwd, "file.txt", "new\n");
	rmSync(marker, { force: true });

	const previous = process.env.GIT_EXTERNAL_DIFF;
	process.env.GIT_EXTERNAL_DIFF = touch;
	t.after(() => {
		if (previous === undefined) delete process.env.GIT_EXTERNAL_DIFF;
		else process.env.GIT_EXTERNAL_DIFF = previous;
	});
	try {
		const snapshot = okSnapshot(await scanChanges(cwd));
		const working = modeOf(snapshot, "working");
		const file = working.files.find(item => item.path === "file.txt")!;
		assert.ok(file);
		assert.equal(file.additions, 1);
		assert.equal(file.deletions, 1);
		const patch = await loadPatch(snapshot.repo, "working", file);
		assert.equal(patch.ok, true);
		assert.match(patch.text, /\+new/);
		assert.equal(existsSync(marker), false, "no configured Git command should run");
	} finally {
		delete process.env.GIT_EXTERNAL_DIFF;
	}
});

test("non-repositories and missing directories fail gracefully", async t => {
	const plain = mkdtempSync(join(tmpdir(), "pi-diff-plain-"));
	t.after(() => rmSync(plain, { recursive: true, force: true }));
	const result = await scanChanges(plain);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.kind, "not-repo");
		assert.match(result.reason, /not a Git repository/);
	}
	const missing = await scanChanges(join(plain, "does-not-exist"));
	assert.equal(missing.ok, false);
	if (!missing.ok) assert.match(missing.reason, /not available/);
});

test("file list and patches are bounded and draft questions stay concise", async t => {
	const cwd = makeRepo(t);
	// Many untracked files exercise the file cap.
	for (let i = 0; i < MAX_FILES + 5; i++) {
		write(cwd, `many/file-${String(i).padStart(4, "0")}.txt`, "x\n");
	}
	write(cwd, "large.txt", Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n") + "\n");
	const snapshot = okSnapshot(await scanChanges(cwd));
	const working = modeOf(snapshot, "working");
	assert.equal(working.files.length, MAX_FILES);
	assert.equal(working.total, MAX_FILES + 6);
	assert.equal(working.omitted, 6);
	assert.equal(working.complete, true);
	assert.equal(working.truncated, true);

	const large = working.files.find(file => file.path === "large.txt")!;
	assert.ok(large);
	const bounded = await loadPatch(snapshot.repo, "working", large, { maxBytes: 1024 });
	assert.equal(bounded.ok, true);
	assert.equal(bounded.truncated, true);
	assert.ok(Buffer.byteLength(bounded.text, "utf8") <= 1024);

	const question = buildDraftQuestion(working, large, { text: Array.from({ length: 500 }, (_, i) => `+line ${i} with padding ${"x".repeat(20)}`).join("\n"), truncated: true });
	assert.match(question, /^Please review this change in large\.txt \(Working tree vs empty repository\):/);
	assert.match(question, /… diff truncated …/);
	assert.ok(question.length < 4500, `question was ${question.length} characters`);
	assert.ok(question.split("\n").length < 140);
});

test("line-limited patches mark truncation only when a line is actually dropped", async t => {
	const cwd = makeRepo(t);
	write(cwd, "lines.txt", Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n");
	const snapshot = okSnapshot(await scanChanges(cwd));
	const file = modeOf(snapshot, "working").files.find(item => item.path === "lines.txt")!;
	const full = await loadPatch(snapshot.repo, "working", file);
	assert.equal(full.ok, true);
	const lines = full.text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	const exact = await loadPatch(snapshot.repo, "working", file, { maxLines: lines.length });
	assert.equal(exact.ok, true);
	assert.equal(exact.truncated, false);
	assert.equal(exact.text, full.text);
	const shorter = await loadPatch(snapshot.repo, "working", file, { maxLines: lines.length - 1 });
	assert.equal(shorter.ok, true);
	assert.equal(shorter.truncated, true);
	assert.equal(shorter.text.split("\n").length, lines.length - 1);
});

test("paths and text helpers reject traversal and strip terminal controls", () => {
	assert.equal(isSafeRepoPath("src/a.txt"), true);
	assert.equal(isSafeRepoPath("weird name\n\t.txt"), true);
	assert.equal(isSafeRepoPath("../secret"), false);
	assert.equal(isSafeRepoPath("/etc/passwd"), false);
	assert.equal(isSafeRepoPath("a/../../b"), false);
	assert.equal(isSafeRepoPath("C:\\secret"), false);
	assert.equal(isSafeRepoPath("a\0b"), false);
	assert.equal(normalizeRepoPath("./src/a.txt"), "src/a.txt");
	assert.equal(normalizeRepoPath("../src/a.txt"), undefined);
	assert.equal(safeDiffText("+safe\x1b[31mred\x1b[0m\x1b]0;title\x07\r\nnext"), "+safered\nnext");
});
