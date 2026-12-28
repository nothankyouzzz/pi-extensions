import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";

export type Pins = Record<string, string>;

const validName = /^[^\s\x00-\x1f\x7f]{1,64}$/u;
const unsafePath = /[\x00-\x1f\x7f]/u;

export function pinsFile() {
	return join(getAgentDir(), "session-cwd.json");
}

export function pinName(name: string) {
	if (!validName.test(name) || ["__proto__", "prototype", "constructor"].includes(name)) {
		throw new Error("Bookmark names must be 1–64 non-whitespace printable characters.");
	}
	return name;
}

export function loadPins(path = pinsFile()): Pins {
	const value = readPreferencesFile(path);
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
	for (const key of Object.keys(value)) if (key !== "pins") throw new Error(`Unknown setting: ${key}`);
	const raw = (value as { pins?: unknown }).pins;
	if (raw === undefined) return {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("pins must be an object.");
	const entries: [string, string][] = [];
	for (const [name, target] of Object.entries(raw)) {
		pinName(name);
		if (typeof target !== "string" || !isAbsolute(target) || unsafePath.test(target)) {
			throw new Error(`Invalid directory for bookmark ${name}.`);
		}
		entries.push([name, target]);
	}
	return Object.fromEntries(entries);
}

export function savePins(pins: Pins, path = pinsFile()) {
	writePreferencesFile(path, { pins });
}
