import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, opendir, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface SessionFile { path: string; cwd: string; id: string; modified: Date }
type ScanOptions = { cwd?: string; projectFolders?: boolean; signal?: AbortSignal };
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function sameProject(left: string, right: string) {
	if (!isAbsolute(left) || !isAbsolute(right)) return false;
	const key = (cwd: string) => process.platform === "win32" ? resolve(cwd).toLowerCase() : resolve(cwd);
	return key(left) === key(right);
}

/** Discover sessions without building Pi's concatenated allMessagesText. */
export async function* scanSessionHeaders(dir: string, options: ScanOptions = {}): AsyncGenerator<SessionFile> {
	const { cwd, projectFolders, signal } = options;
	signal?.throwIfAborted();
	const entries = await opendir(dir).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!entries) return;
	const buffer = Buffer.allocUnsafe(16384);
	for await (const entry of entries) {
		signal?.throwIfAborted();
		const path = join(dir, entry.name);
		if (projectFolders) {
			if (entry.isDirectory()) yield* scanSessionHeaders(path, { cwd, signal });
			continue;
		}
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		let item: SessionFile;
		try {
			const file = await open(path, flags);
			try {
				const stat = await file.stat();
				if (!stat.isFile()) continue;
				const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
				const end = buffer.subarray(0, bytesRead).indexOf(10);
				if (end === -1) continue;
				const header = JSON.parse(buffer.toString("utf8", 0, end));
				if (header?.type !== "session" || typeof header.id !== "string" || !header.id ||
					typeof header.cwd !== "string" || !isAbsolute(header.cwd) || (cwd && !sameProject(header.cwd, cwd))) continue;
				item = { path, id: header.id, cwd: header.cwd, modified: stat.mtime };
			} finally { await file.close(); }
		} catch { continue; } // Malformed, unreadable or concurrently removed.
		signal?.throwIfAborted();
		yield item;
	}
	signal?.throwIfAborted();
}

export async function sessionFiles(dir: string, limit: number, options: ScanOptions = {}) {
	const newest: SessionFile[] = [];
	const trim = () => {
		newest.sort((a, b) => b.modified.getTime() - a.modified.getTime() || b.path.localeCompare(a.path));
		if (newest.length > limit) newest.length = limit;
	};
	for await (const item of scanSessionHeaders(dir, options)) {
		newest.push(item);
		if (newest.length >= limit * 2) trim();
	}
	trim();
	return newest;
}

async function* blocks(file: FileHandle, start: number, end: number, signal?: AbortSignal) {
	while (start < end) {
		signal?.throwIfAborted();
		const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - start));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
		if (!bytesRead) throw new Error("Session changed during capture. Retry when idle.");
		start += bytesRead;
		yield buffer.subarray(0, bytesRead);
	}
}

interface Range {
	maxBytes: number;
	maxLineBytes: number;
	signal?: AbortSignal;
	from?: "head" | "tail";
	strict?: boolean;
}

/** A bounded JSONL byte range. The caller owns supplied handles and decides
 * which records to parse. Never present an incomplete boundary row as data. */
export async function readJsonlRange(source: string | FileHandle, visit: (line: string, nextByte: number) => boolean | void, options: Range) {
	const { signal, maxBytes, maxLineBytes, strict } = options;
	signal?.throwIfAborted();
	const file = typeof source === "string" ? await open(source, flags) : source;
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("Not a session file.");
		const count = Math.max(0, Math.min(maxBytes, stat.size));
		const start = options.from === "head" ? 0 : stat.size - count;
		let truncated = count < stat.size, stopped = false, skip = false, bytes = 0;
		if (strict && truncated) throw new Error("Session changed during capture. Retry when idle.");
		if (start && count) {
			const previous = Buffer.alloc(1);
			await file.read(previous, 0, 1, start - 1);
			skip = previous[0] !== 10;
		}
		let parts: Buffer[] = [], length = 0;
		function finish(next: number) {
			if (!skip) {
				const row = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
				const line = row.toString("utf8", 0, row.at(-1) === 13 ? row.length - 1 : row.length);
				if (strict || line.trim()) stopped = visit(line, next) === false;
			}
			parts = []; length = 0; skip = false;
		}
		for await (const chunk of blocks(file, start, start + count, signal)) {
			let pos = 0;
			while (pos < chunk.length && !stopped) {
				const end = chunk.indexOf(10, pos);
				const part = chunk.subarray(pos, end < 0 ? chunk.length : end);
				length += part.length;
				if (length > maxLineBytes) {
					if (strict) throw new Error(`Session row exceeds ${maxLineBytes} bytes.`);
					skip = truncated = true;
				}
				if (!skip) parts.push(part);
				if (end < 0) break;
				pos = end + 1;
				finish(start + bytes + pos);
			}
			bytes += chunk.length;
			if (stopped) break;
		}
		if (!stopped && length && start + bytes === stat.size) finish(stat.size);
		signal?.throwIfAborted();
		return { bytes, truncated, stopped };
	} finally { if (typeof source === "string") await file.close(); }
}

/** Publish a new, private session without ever opening the source for writing.
 * Retain the original tree bytes (including unknown fields) and replace only
 * the header. The caller must have validated this exact open descriptor. */
export async function publishPrivateCopy(source: FileHandle, target: string, header: object, offset: number, size: number, signal: AbortSignal) {
	const tmp = join(dirname(target), `.${randomUUID()}.tmp`);
	const file = await open(tmp, "wx", 0o600);
	async function* content() {
		yield JSON.stringify(header) + "\n";
		let last: number | undefined;
		for await (const chunk of blocks(source, offset, size, signal)) {
			last = chunk.at(-1);
			yield chunk;
		}
		if (last !== undefined && last !== 10) yield "\n";
	}
	try {
		await file.writeFile(content(), { signal });
		await file.sync();
		const original = await file.stat({ bigint: true });
		signal.throwIfAborted();
		await link(tmp, target);
		return async () => {
			const actual = await lstat(target, { bigint: true }).catch(error => {
				if (error.code !== "ENOENT") throw error;
			});
			if (actual && actual.dev === original.dev && actual.ino === original.ino) await unlink(target);
		};
	} finally {
		try { await file.close(); } finally { await unlink(tmp); }
	}
}
