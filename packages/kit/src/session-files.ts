import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export interface SessionFile { path: string; cwd: string; id: string; modified: Date }

export function sameProject(left: string, right: string) {
	if (!isAbsolute(left) || !isAbsolute(right)) return false;
	const key = (cwd: string) => process.platform === "win32" ? resolve(cwd).toLowerCase() : resolve(cwd);
	return key(left) === key(right);
}

/** Pi's SessionManager.list assembles allMessages from every full transcript.
 * Search and metrics need a bounded shortlist of headers, not that index. */
export async function sessionFiles(dir: string, limit: number, options: {
	cwd?: string; projectFolders?: boolean; signal?: AbortSignal;
} = {}) {
	const { cwd, projectFolders, signal } = options;
	const newest: SessionFile[] = [];
	const buffer = Buffer.alloc(16384);
	const trim = () => {
		newest.sort((a, b) => b.modified.getTime() - a.modified.getTime() || b.path.localeCompare(a.path));
		if (newest.length > limit) newest.length = limit;
	};

	async function visit(folder: string, nested: boolean) {
		signal?.throwIfAborted();
		const entries = await opendir(folder).catch(error => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!entries) return;
		for await (const entry of entries) {
			signal?.throwIfAborted();
			const path = join(folder, entry.name);
			if (nested) {
				if (entry.isDirectory()) await visit(path, false);
				continue;
			}
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			try {
				const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
				try {
					const stat = await file.stat();
					if (!stat.isFile()) continue;
					const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
					const end = buffer.subarray(0, bytesRead).indexOf(10);
					if (end === -1) continue;
					const header = JSON.parse(buffer.toString("utf8", 0, end));
					if (header?.type !== "session" || typeof header.id !== "string" || !header.id ||
						typeof header.cwd !== "string" || !isAbsolute(header.cwd) || (cwd && !sameProject(header.cwd, cwd))) continue;
					newest.push({ path, id: header.id, cwd: header.cwd, modified: stat.mtime });
					if (newest.length >= limit * 2) trim();
				} finally { await file.close(); }
			} catch { /* Skip unreadable, malformed or concurrently removed entries. */ }
		}
	}
	await visit(dir, projectFolders === true);
	signal?.throwIfAborted();
	trim();
	return newest;
}
