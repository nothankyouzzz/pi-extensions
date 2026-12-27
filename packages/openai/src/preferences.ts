import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Speed } from "./capabilities.ts";

export function readPreferences(path: string): Record<string, unknown> {
	try {
		const data = JSON.parse(readFileSync(path, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid speed.json");
		return data;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

// The exclusive temporary file doubles as a lock. Read *after* acquiring it so
// two Pi instances changing different models cannot overwrite each other's edits.
export function saveSpeed(path: string, key: string, speed: Speed) {
	const lock = `${path}.lock`;
	const fd = openSync(lock, "wx", 0o600);
	try {
		const data = readPreferences(path);
		if (speed === "standard") delete data[key];
		else data[key] = speed;
		writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
		renameSync(lock, path);
	} catch (error) {
		unlinkSync(lock);
		throw error;
	} finally {
		closeSync(fd);
	}
}
