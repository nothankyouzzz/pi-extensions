import { createHash } from "node:crypto";
import { MAX_FILE_BYTES, readTrackedFile, resolveTrackedPath, writeTrackedFile, type FileRead } from "./files.ts";

type Existing = Extract<FileRead, { exists: true }>;
export type FilePatch = { path: string; version: string; edits: { oldText: string; newText: string }[] };
const batchLimit = 1024 * 1024;

function version(file: Existing) {
	return createHash("sha256").update(`${file.identity}:${file.mode}:`).update(file.text).digest("hex");
}

/** A version identifies the actual file, permissions and exact UTF-8 bytes. */
export async function snapshots(cwd: string, paths: readonly string[], guard: () => void) {
	if (!paths.length || paths.length > 20) throw new Error("Request 1–20 files.");
	const files = [];
	const seen = new Set<string>();
	let bytes = 0;
	for (const name of paths) {
		guard();
		const path = await resolveTrackedPath(cwd, name);
		const file = await readTrackedFile(path);
		if (!file.exists) throw new Error(`Missing file: ${path.rel}`);
		if (seen.has(file.identity)) throw new Error(`Duplicate target: ${path.rel}`);
		seen.add(file.identity);
		bytes += file.bytes;
		if (bytes > batchLimit) throw new Error("Batch exceeds 1 MiB. Split it into smaller groups.");
		files.push({ path, file, version: version(file) });
	}
	guard();
	return files;
}

function replace(text: string, patch: FilePatch) {
	const spans = patch.edits.map(({ oldText, newText }) => {
		const at = text.indexOf(oldText);
		if (!oldText || at < 0 || text.indexOf(oldText, at + 1) !== -1) {
			throw new Error(`Expected one exact match in ${patch.path}.`);
		}
		if (newText.includes("\0") || Buffer.from(newText).toString() !== newText) throw new Error("Expected UTF-8 text.");
		return { at, end: at + oldText.length, newText };
	}).sort((a, b) => a.at - b.at);
	let result = "", cursor = 0;
	for (const span of spans) {
		if (span.at < cursor) throw new Error(`Overlapping edits in ${patch.path}.`);
		result += text.slice(cursor, span.at) + span.newText;
		cursor = span.end;
	}
	return result + text.slice(cursor);
}

export async function prepare(cwd: string, patches: readonly FilePatch[], guard: () => void) {
	const originals = await snapshots(cwd, patches.map(p => p.path), guard);
	let bytes = 0;
	return originals.map((original, i) => {
		const patch = patches[i];
		if (original.version !== patch.version) throw new Error(`Version conflict: ${patch.path}. Read again.`);
		const text = replace(original.file.text, patch);
		const size = Buffer.byteLength(text);
		bytes += size;
		if (size > MAX_FILE_BYTES || bytes > batchLimit) throw new Error(`Result too large: ${patch.path}.`);
		return { ...original, text, size };
	});
}

/** Atomic per file. Roll back only our own exact replacements, never another
 * writer's work. A lost session/trust revokes rollback as well as forward writes. */
export async function commit(plan: Awaited<ReturnType<typeof prepare>>, guard: () => void, recoveryGuard = guard) {
	const written: { item: typeof plan[number]; replacement: Existing }[] = [];
	try {
		for (const item of plan) {
			if (item.file.text === item.text) continue;
			const identity = await writeTrackedFile(item.path, item.text, item.file, guard);
			written.push({ item, replacement: { ...item.file, text: item.text, bytes: item.size, identity } });
			guard();
		}
	} catch (error) {
		if (!written.length) throw error;
		const unrestored: string[] = [];
		for (const { item, replacement } of written.reverse()) {
			try { await writeTrackedFile(item.path, item.file.text, replacement, recoveryGuard); }
			catch { unrestored.push(item.path.rel); }
		}
		const reason = error instanceof Error ? error.message : "Write failed.";
		throw new Error(`${reason} ${unrestored.length ? `Not restored; review: ${unrestored.join(", ")}` : "Earlier writes rolled back. Read fresh versions."}`);
	}
	return written.map(({ item, replacement }) => ({ path: item.path.rel, root: item.path.root, before: item.file.text,
		after: item.text, previousIdentity: item.file.identity, identity: replacement.identity, version: version(replacement) }));
}
