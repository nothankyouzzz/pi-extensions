import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

export const MAX_FILE_BYTES = 256 * 1024;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export class WorkspaceFileError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "WorkspaceFileError";
		this.code = code;
	}
}

export interface TrackedPath {
	root: string;
	abs: string;
	rel: string;
}

// Keep 64-bit device and inode values exact, including on Windows volumes.
// A primitive key also keeps UI copies detached from the checkpoint book.
function identity(stat: BigIntStats) {
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export type FileRead =
	| { exists: true; text: string; bytes: number; mode: number; identity: string }
	| { exists: false };

const SENSITIVE_SEGMENTS = new Set([
	".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".azure", "secret", "secrets", "credential", "credentials",
]);

const SENSITIVE_NAMES = new Set([
	".npmrc", ".netrc", "_netrc", ".git-credentials", ".pgpass", ".pypirc", ".htpasswd",
	"auth.json", "credentials.json", "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml",
]);

const SENSITIVE_EXTENSIONS = /\.(pem|key|p12|pfx|p8|jks|keystore|kdbx|age|gpg|asc)$/i;
const CREDENTIAL_BASENAME = /(?:^|[._-])(?:secret|secrets|credential|credentials)(?:[._-]|$)/i;
const PRIVATE_KEY_NAME = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?$/;

/** Path heuristics only. Content is not scanned for secrets. */
export function isSensitivePath(rel: string): boolean {
	const parts = rel.split("/");
	for (const part of parts) {
		if (SENSITIVE_SEGMENTS.has(part.toLowerCase())) return true;
	}
	const base = (parts.at(-1) ?? "").toLowerCase();
	if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return true;
	if (SENSITIVE_NAMES.has(base)) return true;
	if (SENSITIVE_EXTENSIONS.test(base) || PRIVATE_KEY_NAME.test(base)) return true;
	if (CREDENTIAL_BASENAME.test(base)) return true;
	if (base.includes("service-account") && /\.(json|ya?ml)$/.test(base)) return true;
	return false;
}

function within(root: string, candidate: string): string | null {
	const rel = relative(root, candidate);
	if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
	return rel;
}

/** Resolve a lexical path into the canonical workspace root without following file symlinks. */
export async function resolveTrackedPath(cwd: string, input: string): Promise<TrackedPath> {
	if (!input || typeof input !== "string" || input.includes("\0")) {
		throw new WorkspaceFileError("path", "Path is empty or invalid.");
	}
	let root: string;
	try {
		root = await realpath(cwd);
	} catch {
		throw new WorkspaceFileError("workspace", "Workspace is not accessible.");
	}
	const candidate = isAbsolute(input) ? resolve(input) : resolve(cwd, input);
	let rel = within(cwd, candidate);
	if (rel === null) rel = within(root, candidate);
	if (rel === null) throw new WorkspaceFileError("outside", "Path is outside the workspace.");
	const posix = rel.split(sep).join("/");
	if (posix.split("/").some(part => part.toLowerCase() === ".git")) {
		throw new WorkspaceFileError("git", "Refusing to track .git paths.");
	}
	if (isSensitivePath(posix)) throw new WorkspaceFileError("sensitive", "Refusing to track sensitive paths.");
	const abs = resolve(root, rel);
	if (within(root, abs) === null) throw new WorkspaceFileError("outside", "Path is outside the workspace.");
	return { root, abs, rel: posix };
}

function missing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error
		&& (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function assertNoSymlinkParents(path: TrackedPath): Promise<void> {
	const parts = path.rel.split("/");
	let current = path.root;
	for (const part of parts.slice(0, -1)) {
		current = join(current, part);
		let info;
		try {
			info = await lstat(current);
		} catch (error) {
			if (missing(error)) return;
			throw new WorkspaceFileError("unreadable", "Cannot inspect the path.");
		}
		if (info.isSymbolicLink()) throw new WorkspaceFileError("symlink", "Refusing to follow symbolic links.");
		if (!info.isDirectory()) throw new WorkspaceFileError("not-file", "Path parent is not a directory.");
	}
}

/** Read a regular, single-link UTF-8 text file. Missing target returns exists: false. */
export async function readTrackedFile(path: TrackedPath, maxBytes = MAX_FILE_BYTES): Promise<FileRead> {
	await assertNoSymlinkParents(path);
	let info;
	try {
		info = await lstat(path.abs, { bigint: true });
	} catch (error) {
		if (missing(error)) return { exists: false };
		throw new WorkspaceFileError("unreadable", "Cannot inspect the file.");
	}
	if (info.isSymbolicLink()) throw new WorkspaceFileError("symlink", "Refusing to follow symbolic links.");
	if (!info.isFile()) throw new WorkspaceFileError("not-file", "Path is not a regular file.");
	if (info.nlink > 1n) throw new WorkspaceFileError("hardlink", "Refusing files with multiple hard links.");
	if (info.size > maxBytes) throw new WorkspaceFileError("large", `File is larger than ${maxBytes} bytes.`);

	let handle;
	try {
		handle = await open(path.abs, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
		const stat = await handle.stat({ bigint: true });
		if (!stat.isFile()) throw new WorkspaceFileError("not-file", "Path is not a regular file.");
		if (identity(stat) !== identity(info)) {
			throw new WorkspaceFileError("changed", "File changed while being read.");
		}
		if (stat.nlink > 1n) throw new WorkspaceFileError("hardlink", "Refusing files with multiple hard links.");
		if (stat.size > BigInt(maxBytes)) throw new WorkspaceFileError("large", `File is larger than ${maxBytes} bytes.`);
		// Never let an append racing the stat turn a bounded read into an unbounded allocation.
		const buffer = Buffer.alloc(Number(stat.size));
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) throw new WorkspaceFileError("changed", "File changed while being read.");
			offset += bytesRead;
		}
		const final = await handle.stat({ bigint: true });
		if (final.ctimeNs !== stat.ctimeNs || final.size !== stat.size || final.nlink !== 1n) {
			throw new WorkspaceFileError("changed", "File changed while being read.");
		}
		if (buffer.includes(0) || !isUtf8(buffer)) throw new WorkspaceFileError("binary", "Refusing binary files.");
		return {
			exists: true, text: buffer.toString("utf8"), bytes: buffer.length,
			mode: Number(stat.mode & 0o777n), identity: identity(stat),
		};
	} catch (error) {
		if (error instanceof WorkspaceFileError) throw error;
		if (missing(error)) return { exists: false };
		throw new WorkspaceFileError("unreadable", "Cannot read the file.");
	} finally {
		await handle?.close().catch(() => {});
	}
}

type ExpectedFile = Extract<FileRead, { exists: true }>;

function matchesExpected(file: FileRead, expected: ExpectedFile): boolean {
	return file.exists && file.identity === expected.identity && file.text === expected.text && file.mode === expected.mode;
}

/** Atomically replace an existing checked text file, preserving its permissions. */
export async function writeTrackedFile(path: TrackedPath, content: string, expected: ExpectedFile, guard?: () => void): Promise<string> {
	guard?.();
	const current = await readTrackedFile(path);
	if (!matchesExpected(current, expected)) {
		throw new WorkspaceFileError("changed", "File changed while preparing replacement.");
	}
	await assertNoSymlinkParents(path);
	const tmp = join(dirname(path.abs), `.pi-workspace-${randomBytes(8).toString("hex")}.tmp`);
	const buffer = Buffer.from(content, "utf8");
	let handle;
	try {
		guard?.();
		handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, expected.mode);
		await handle.writeFile(buffer);
		await handle.chmod(expected.mode);
		await handle.sync();
		const replacement = identity(await handle.stat({ bigint: true }));
		await handle.close();
		handle = undefined;
		const again = await readTrackedFile(path);
		if (!matchesExpected(again, expected)) {
			throw new WorkspaceFileError("changed", "File changed while preparing replacement.");
		}
		guard?.();
		await rename(tmp, path.abs);
		return replacement;
	} catch (error) {
		await handle?.close().catch(() => {});
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

/** Write a private, temporary copy without touching any workspace file. */
export async function writeTempCopy(text: string, prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	const path = join(dir, "content.txt");
	try {
		await writeFile(path, Buffer.from(text, "utf8"), { flag: "wx", mode: 0o600 });
	} catch (error) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
	return path;
}
