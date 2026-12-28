import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, renameSync, unlinkSync, type BigIntStats } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	SessionManager, type CustomEntry, type ExtensionCommandContext, type SessionHeader,
} from "@earendil-works/pi-coding-agent";

const change = "session-cwd";
type Manager = ExtensionCommandContext["sessionManager"];
export type Mode = "move" | "fork";

export function previousDirectory(session: Manager) {
	const entry = session.getBranch().findLast(e => e.type === "custom" && e.customType === change);
	if (entry?.type === "custom" && typeof entry.data === "string") return entry.data;
}

const stamp = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function unchanged(path: string, before: BigIntStats | undefined) {
	const after = stamp(path);
	if (!before || !after) return before === after;
	return before.dev === after.dev && before.ino === after.ino &&
		before.size === after.size && before.ctimeNs === after.ctimeNs;
}

export function inspect(session: Manager) {
	const file = session.getSessionFile();
	const header = session.getHeader();
	if (!file || !header) throw new Error("Cannot change directories in a --no-session run.");
	const original = stamp(file);
	const entries = session.getEntries();
	const cwd = session.getCwd();
	const dir = session.getSessionDir();
	if (!original && entries.some(e => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"))) {
		throw new Error("The current session file is missing. Restore it before switching.");
	}
	// The read-only extension facade exposes the effective session directory.
	// Ask Pi for its default instead of reproducing Pi's directory encoding.
	const customDir = dir === SessionManager.create(cwd).getSessionDir() ? undefined : dir;
	// "Continue" after a directory rename keeps the old file but overrides
	// the runtime cwd. /cd . can make that temporary choice permanent.
	const managedDir = dirname(file) === resolve(dir) || dirname(file) === SessionManager.create(header.cwd).getSessionDir();
	const managed = managedDir && file.endsWith(`_${header.id}.jsonl`);
	return {
		cwd, file, header, entries, customDir, original, leaf: session.getLeafId(),
		canMove: !original || (managed && original.isFile()),
	};
}

type Source = ReturnType<typeof inspect>;

export function checkSource(ctx: ExtensionCommandContext, source: Source) {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the current turn and queued messages to finish.");
	const session = ctx.sessionManager;
	if (session.getSessionFile() !== source.file || session.getCwd() !== source.cwd || ctx.cwd !== source.cwd ||
		session.getLeafId() !== source.leaf ||
		session.getEntries().length !== source.entries.length || !unchanged(source.file, source.original)) {
		throw new Error("The session changed during /cd. Retry from the current branch.");
	}
}

// A branch selected with /tree may not be the last physical row. Persist the
// active cursor as a non-model entry; keep siblings, labels and checkpoints.
function* lines(header: SessionHeader, source: Source, move: boolean) {
	const cursor: CustomEntry<string> = {
		type: "custom", customType: change, data: source.cwd,
		id: randomUUID(), parentId: source.leaf, timestamp: new Date().toISOString(),
	};
	yield JSON.stringify(header) + "\n";
	let bytes = Buffer.byteLength(JSON.stringify(source.header)) + 1;
	for (const entry of source.entries) {
		const line = JSON.stringify(entry) + "\n";
		bytes += Buffer.byteLength(line);
		yield line;
	}
	// Pi writes one compact JSON object per line. A second writer may have
	// appended to the file before /cd started, outside the live session tree.
	if (move && source.original && BigInt(bytes) !== source.original.size) {
		throw new Error("The on-disk session differs from this view. Resume it again before moving.");
	}
	yield JSON.stringify(cursor) + "\n";
}

export async function prepare(source: Source, target: string, mode: Mode) {
	if (mode === "move" && !source.canMove) throw new Error("Only Pi-managed session files can be moved.");
	// SessionManager.create reserves a path in memory. We need Pi's naming,
	// but forkFrom always replaces the creation time and parent, even with an explicit ID.
	const move = mode === "move";
	const next = SessionManager.create(target, source.customDir, move
		? { id: source.header.id }
		: { parentSession: source.original ? source.file : undefined });
	const path = next.getSessionFile()!;
	const id = next.getSessionId();
	const header = move ? { ...source.header, cwd: target } : next.getHeader()!;
	const existing = SessionManager.findById(target, id, source.customDir);
	if (existing && existing !== source.file) throw new Error("This session ID already exists there. Choose Fork instead.");

	// Never edit an open session file. Write under a non-JSONL name, then
	// publish the complete file without replacing an existing destination.
	const dir = dirname(path);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `.${randomUUID()}.tmp`);
	const handle = await open(tmp, "wx", 0o600);
	try {
		await handle.writeFile(lines(header, source, move));
		await handle.sync();
		linkSync(tmp, path);
	} finally {
		await handle.close();
		await rm(tmp, { force: true });
	}
	const created = stamp(path);
	return {
		path, id,
		discard() {
			if (created && unchanged(path, created)) unlinkSync(path);
		},
		archive() {
			if (!move || !source.original) return;
			const live = stamp(path);
			if (!live || !created || live.dev !== created.dev || live.ino !== created.ino) {
				throw new Error("The destination file changed during the switch.");
			}
			if (!unchanged(source.file, source.original)) throw new Error("The original changed during the switch.");
			const backup = source.file + ".moved";
			if (stamp(backup)) throw new Error("A backup already exists.");
			renameSync(source.file, backup);
		},
	};
}
