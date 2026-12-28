import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	loadSessionPrefs, MAX_PREF_SESSIONS, MAX_SESSION_NAME, normalizeSessionName,
	saveSessionPrefs, sessionPrefsFile, validateSessionPrefs,
} from "../src/session-prefs.ts";

function tempDir(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-sessions-prefs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("session preferences sidecar is private, keyed by stable id and never stores paths or transcripts", t => {
	const dir = tempDir(t);
	const home = join(dir, "home");
	const path = join(home, "agent", "history-sessions.json");
	assert.equal(existsSync(path), false);
	assert.deepEqual(loadSessionPrefs(path), {});

	const prefs = {
		alpha: { pinned: true, archived: true, name: "My session" },
		beta: { pinned: true },
	};
	saveSessionPrefs(prefs, path);
	assert.deepEqual(loadSessionPrefs(path), prefs);
	const raw = JSON.parse(readFileSync(path, "utf8"));
	assert.deepEqual(raw, { version: 1, sessions: prefs });
	const text = JSON.stringify(raw);
	assert.doesNotMatch(text, /\/sessions\/|\.jsonl|secret transcript|tool result/);
	if (process.platform !== "win32") {
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(statSync(join(home, "agent")).mode & 0o777, 0o700);
	}
	const cleaned = validateSessionPrefs({ version: 1, sessions: { alpha: { pinned: false, archived: undefined, name: undefined }, beta: {} } });
	assert.deepEqual(cleaned, {});
});

test("session preferences reject unknown fields, bad ids, invalid names and bad versions", () => {
	const bad: unknown[] = [
		[],
		{ version: 2, sessions: {} },
		{ version: 1 },
		{ version: 1, sessions: [] },
		{ version: 1, sessions: {}, extra: true },
		{ version: 1, sessions: { "../escape": { pinned: true } } },
		{ version: 1, sessions: { "a/b": { pinned: true } } },
		{ version: 1, sessions: { alpha: { pinned: "yes" } } },
		{ version: 1, sessions: { alpha: { archived: 1 } } },
		{ version: 1, sessions: { alpha: { name: "" } } },
		{ version: 1, sessions: { alpha: { name: " padded " } } },
		{ version: 1, sessions: { alpha: { name: "line\nbreak" } } },
		{ version: 1, sessions: { alpha: { name: "x".repeat(MAX_SESSION_NAME + 1) } } },
		{ version: 1, sessions: { alpha: { extra: true } } },
		{ version: 1, sessions: { alpha: [] } },
	];
	for (const value of bad) assert.throws(() => validateSessionPrefs(value));
	assert.equal(normalizeSessionName("  Name \t"), "Name");
	assert.throws(() => normalizeSessionName("a\nb"));
	const many = Object.fromEntries(Array.from({ length: MAX_PREF_SESSIONS + 1 }, (_, i) => [`s${i}`, { pinned: true }]));
	assert.throws(() => validateSessionPrefs({ version: 1, sessions: many }));
});

test("invalid sidecar files stay visible and are not silently replaced", t => {
	const path = join(tempDir(t), "history-sessions.json");
	writeFileSync(path, "{broken");
	assert.throws(() => loadSessionPrefs(path));
	writeFileSync(path, JSON.stringify({ version: 1, sessions: { alpha: { name: "bad\nname" } } }));
	assert.throws(() => loadSessionPrefs(path));
	assert.throws(() => saveSessionPrefs({ alpha: { name: " padded " } }, path));
});

test("session preferences file follows PI_CODING_AGENT_DIR", t => {
	const dir = tempDir(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	assert.equal(sessionPrefsFile(), join(dir, "agent", "history-sessions.json"));
});
