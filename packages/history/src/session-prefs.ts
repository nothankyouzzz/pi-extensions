import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";

export const SESSION_PREFS_VERSION = 1;
export const MAX_SESSION_NAME = 80;
export const MAX_PREF_SESSIONS = 1000;

export interface SessionPref {
	pinned?: boolean;
	archived?: boolean;
	name?: string;
}

/** Keyed by stable session id only. Never stores paths, transcripts or tool text. */
export type SessionPrefs = Record<string, SessionPref>;

const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const PREF_KEYS = new Set(["pinned", "archived", "name"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

export function sessionPrefsFile() {
	return join(getAgentDir(), "history-sessions.json");
}

export function validSessionId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 128 && SESSION_ID.test(value);
}

export function normalizeSessionName(value: unknown): string {
	if (typeof value !== "string") throw new Error("Session name must be a string.");
	const name = value.trim();
	if (!name || name.length > MAX_SESSION_NAME || CONTROL.test(name)) {
		throw new Error(`Session names must be 1–${MAX_SESSION_NAME} printable characters on one line.`);
	}
	return name;
}

export function validateSessionPrefs(value: unknown): SessionPrefs {
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error("Expected a session preferences object.");
	for (const key of Object.keys(value)) {
		if (key !== "version" && key !== "sessions") throw new Error(`Unknown session preference setting: ${key}`);
	}
	if (value.version !== SESSION_PREFS_VERSION) throw new Error("Unsupported session preferences version.");
	const raw = value.sessions;
	if (!isRecord(raw)) throw new Error("sessions must be an object.");
	const entries = Object.entries(raw);
	if (entries.length > MAX_PREF_SESSIONS) throw new Error(`At most ${MAX_PREF_SESSIONS} session preferences are supported.`);
	const result: SessionPrefs = {};
	for (const [id, item] of entries) {
		if (!validSessionId(id)) throw new Error("Invalid session id in preferences.");
		if (!isRecord(item)) throw new Error(`Invalid preferences for session ${id}.`);
		for (const key of Object.keys(item)) {
			if (!PREF_KEYS.has(key)) throw new Error(`Unknown preference for session ${id}: ${key}`);
		}
		if (item.pinned !== undefined && typeof item.pinned !== "boolean") throw new Error("pinned must be a boolean.");
		if (item.archived !== undefined && typeof item.archived !== "boolean") throw new Error("archived must be a boolean.");
		let name: string | undefined;
		if (item.name !== undefined) {
			name = normalizeSessionName(item.name);
			if (name !== item.name) throw new Error("Session names must be trimmed.");
		}
		const pref: SessionPref = {};
		if (item.pinned) pref.pinned = true;
		if (item.archived) pref.archived = true;
		if (name !== undefined) pref.name = name;
		if (Object.keys(pref).length) result[id] = pref;
	}
	return result;
}

/** Missing file means empty preferences. A broken or invalid file throws. */
export function loadSessionPrefs(path = sessionPrefsFile()): SessionPrefs {
	return validateSessionPrefs(readPreferencesFile(path));
}

/** Validate before writing so a bad caller cannot create an invalid sidecar. */
export function saveSessionPrefs(prefs: SessionPrefs, path = sessionPrefsFile()): void {
	const sessions = validateSessionPrefs({ version: SESSION_PREFS_VERSION, sessions: prefs });
	writePreferencesFile(path, { version: SESSION_PREFS_VERSION, sessions });
}
