import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

export type WorkspaceMode = "inherit" | "share" | "branch";
export interface Workspace {
	cwd: string;
	branch?: string;
	/** Idempotent. Return a notice when a checkout needs human attention. */
	release(): Promise<string | undefined>;
}

const run = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
	const { stdout } = await run("git", args, {
		cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return stdout.replace(/\r?\n$/, "");
}

// Store work outside OS temporary directories. A worker can leave valuable
// uncommitted changes behind even if its process crashes or the host exits.
function baseDir() {
	return process.env.PI_WORKTREE_ROOT || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-workers");
}

async function copyTrackedChanges(root: string, base: string, checkout: string, file: string) {
	// Git emits a lossless patch for tracked changes, including staged additions,
	// modes, deletions and binary data. Never copy untracked/ignored files.
	const patch = await run("git", ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames",
		"--src-prefix=a/", "--dst-prefix=b/", base, "--"], {
		cwd: root, encoding: "buffer", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
	});
	if (!patch.stdout.length) return;
	await writeFile(file, patch.stdout, { flag: "wx", mode: 0o600 });
	try {
		await git(checkout, "apply", "--whitespace=nowarn", "--", file);
	} finally {
		await rm(file, { force: true });
	}
}

export async function openWorkspace(cwd: string, mode: WorkspaceMode, id: string): Promise<Workspace> {
	if (mode === "inherit") return { cwd, release: async () => undefined };
	if (mode !== "share" && mode !== "branch") throw new Error("Expected inherit, share or branch.");
	const root = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
	const suffix = relative(root, await realpath(cwd));
	if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) throw new Error("Outside the repository.");
	const base = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
	const home = baseDir();
	if (!isAbsolute(home)) throw new Error("Worker storage must be an absolute path.");
	await mkdir(home, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(home, "job-"));
	const checkout = join(dir, "repo");
	const branch = "pi-worker/" + id.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) + "-" + randomUUID().slice(0, 12);
	let releasePromise: Promise<string | undefined> | undefined;
	async function cleanup(): Promise<string | undefined> {
		const keep = `Kept worker checkout: ${checkout} (branch ${branch}).`;
		try {
			// Don't trust a path that was repurposed, or prune commits, local
			// changes, ignored artifacts or submodule work on the user's behalf.
			if (await git(checkout, "symbolic-ref", "HEAD") !== "refs/heads/" + branch ||
				await git(checkout, "rev-parse", "HEAD") !== base ||
				await git(checkout, "status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=none")) return keep;
			await git(root, "worktree", "remove", "--", checkout);
		} catch { return keep; }
		await rmdir(dir).catch(() => {});
		try {
			// Never force-remove a branch: it might have been checked out or advanced.
			await git(root, "branch", "-d", "--", branch);
		} catch { return `Checkout removed; branch ${branch} was retained.`; }
	}
	const release = () => releasePromise ??= cleanup();
	try {
		await git(root, "worktree", "add", "--quiet", "-b", branch, checkout, base);
	} catch (error) {
		await rmdir(dir).catch(() => {});
		throw error;
	}
	try {
		if (mode === "share") await copyTrackedChanges(root, base, checkout, join(dir, "tracked.diff"));
		const target = join(checkout, suffix);
		if (!(await stat(target)).isDirectory() || await realpath(target) !== await realpath(checkout) + (suffix ? sep + suffix : "")) {
			throw new Error("Worker directory is not a regular directory in the checkout.");
		}
		return { cwd: target, branch, release };
	} catch (error) {
		const notice = await release();
		if (notice) throw new Error(`Workspace setup failed. ${notice}`, { cause: error });
		throw error;
	}
}
