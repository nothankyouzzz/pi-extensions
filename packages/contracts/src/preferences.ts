import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// A missing preference file means defaults. A broken one must remain visible
// to the caller, not be silently replaced by defaults.
export function readPreferencesFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

// For one small, user-edited document. Not a read-modify-write lock.
export function writePreferencesFile(path: string, value: unknown): void {
	const json = JSON.stringify(value, null, 2);
	if (json === undefined) throw new TypeError("Expected serializable preferences");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, json + "\n", { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}
