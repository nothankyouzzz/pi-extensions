import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const maxFiles = 10_000;
const maxBytes = 64 * 1024 * 1024;

/** A passing exit is evidence only for the workspace it actually checked. */
export function freshness(before?: Stamp, after?: Stamp) {
	if (!before || !after) return "unavailable";
	return before.digest === after.digest ? "passed" : "stale";
}

export interface Stamp {
	revision: string;
	digest: string;
}

/** Read the selected checkout, not another index inherited from a parent
 * Git process. No status filters, hooks, external diff or shell commands. */
async function inventory(cwd: string, signal: AbortSignal) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	const git = async (...args: string[]) => {
		const { stdout } = await exec("git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
			cwd, signal, encoding: "buffer", timeout: 5000, maxBuffer: 4 * 1024 * 1024,
			env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
		}).catch(() => { throw new Error("Cannot inspect Git state. Use a committed working tree within the check limits."); });
		if (!isUtf8(stdout)) throw new Error("Cannot verify non-UTF-8 Git paths.");
		return stdout.toString();
	};
	const [head, index, paths] = await Promise.all([
		git("rev-parse", "--verify", "HEAD^{commit}"),
		git("ls-files", "-z", "--stage", "--", "."),
		git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."),
	]);
	const names = paths.split("\0").filter(Boolean);
	if (names.length > maxFiles) throw new Error("Check scope exceeds 10,000 files.");
	return { revision: head.trim(), index, names };
}

/** HEAD alone misses unstaged work and git status misses edits to an
 * already dirty file. Hash actual bytes as well as file and index metadata. */
export async function workspace(cwd: string, signal: AbortSignal): Promise<Stamp> {
	signal.throwIfAborted();
	const root = await realpath(cwd);
	const { revision, index, names } = await inventory(root, signal);
	const hash = createHash("sha256").update(root).update("\0").update(revision).update(index);
	let budget = maxBytes;
	for (const name of names) {
		signal.throwIfAborted();
		const path = join(root, name);
		hash.update("\0").update(name).update("\0");
		const before = await lstat(path, { bigint: true }).catch(error => {
			if (error.code === "ENOENT") return undefined; // tracked deletion
			throw new Error("Cannot stat a file in the check scope.");
		});
		if (!before) { hash.update("missing"); continue; }
		if (!before.isFile() || await realpath(path) !== path) {
			throw new Error("Cannot verify symlinks, submodules or special files in the check scope.");
		}
		budget -= Number(before.size);
		if (budget < 0) throw new Error("Check scope exceeds 64 MiB.");
		const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = await fd.stat({ bigint: true });
			if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.ctimeNs !== before.ctimeNs) {
				throw new Error("Workspace changed while checking.");
			}
			hash.update(`${stat.mode}:${stat.size}:${stat.ctimeNs}:`);
			let remaining = Number(stat.size);
			const chunk = Buffer.allocUnsafe(Math.min(remaining, 64 * 1024));
			while (remaining) {
				signal.throwIfAborted();
				const { bytesRead } = await fd.read(chunk, 0, Math.min(remaining, chunk.length));
				if (!bytesRead) throw new Error("File changed while checking.");
				hash.update(chunk.subarray(0, bytesRead));
				remaining -= bytesRead;
			}
			if ((await fd.stat({ bigint: true })).ctimeNs !== stat.ctimeNs) throw new Error("File changed while checking.");
		} finally { await fd.close(); }
	}
	return { revision, digest: hash.digest("hex") };
}
