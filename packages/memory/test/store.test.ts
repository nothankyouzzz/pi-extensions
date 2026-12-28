import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	addNote, addProposal, approveProposal, cleanText, findItem, itemsFor, loadMemory, MAX_NOTES,
	MAX_PROPOSALS, MAX_TEXT, MemoryError, moveProposal, projectKey, removeItem, saveMemory,
	updateItemText, validateDocument, validateSource, type MemoryDocument,
} from "../src/store.ts";

function tempFile(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-memory-store-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "memory.json");
}

const source = (sessionId = "session-a", entryId: string | null = "entry-1") => ({ sessionId, entryId });

test("project keys are stable, isolated and do not contain paths", () => {
	const a = projectKey("/tmp/project-a");
	assert.match(a, /^[a-f0-9]{64}$/);
	assert.equal(a, projectKey("/tmp/project-a/"));
	assert.equal(a, projectKey("/tmp/project-a/./"));
	assert.notEqual(a, projectKey("/tmp/project-b"));
	assert.equal(JSON.stringify(a).includes("project-a"), false);
	assert.throws(() => projectKey("  "), MemoryError);
	assert.throws(() => projectKey(undefined as never), MemoryError);
});

test("text and source validation normalizes newlines and rejects unsafe input", () => {
	assert.equal(cleanText("  hello\r\nworld  "), "hello\nworld");
	assert.equal(cleanText("a\tb"), "a\tb");
	for (const bad of ["", "   ", 42, "x".repeat(MAX_TEXT + 1), "bad\u0000text", "bad\u2028line"]) {
		assert.throws(() => cleanText(bad), MemoryError);
	}
	assert.deepEqual(validateSource({ sessionId: "session-1", entryId: null }), { sessionId: "session-1", entryId: null });
	for (const bad of [null, [], {}, { sessionId: "", entryId: null }, { sessionId: "has space", entryId: null }, { sessionId: "s", entryId: "e", extra: 1 }, { sessionId: "s", entryId: 1 }]) {
		assert.throws(() => validateSource(bad), MemoryError);
	}
});

test("records enforce scope, limits and unique ids; mutations preserve source", () => {
	const project = projectKey("/tmp/project-a");
	const other = projectKey("/tmp/project-b");
	const doc: MemoryDocument = { version: 1, notes: [], proposals: [] };
	assert.throws(() => addNote(doc, { text: "x", scope: "project" }, source()), MemoryError);
	assert.throws(() => addNote(doc, { text: "x", scope: "project", projectId: "bad" }, source()), MemoryError);
	const local = addNote(doc, { text: "Local fact", scope: "project", projectId: project }, source("s1", "e1"));
	const global = addNote(doc, { text: "Global fact", scope: "global", projectId: project }, source("s2", null));
	assert.equal(local.project, project);
	assert.equal(global.project, undefined);
	assert.equal(findItem(doc, local.id, "note", "project", project)?.id, local.id);
	assert.equal(findItem(doc, local.id, "note", "project", other), undefined);
	assert.equal(findItem(doc, global.id, "note", "project", project), undefined);
	assert.equal(findItem(doc, global.id, "note", "global", other)?.id, global.id);
	assert.deepEqual(itemsFor(doc, "project", project).map(item => item.id), [local.id]);
	assert.deepEqual(itemsFor(doc, "project", other), []);
	assert.deepEqual(itemsFor(doc, "global", other).map(item => item.id), [global.id]);

	const proposal = addProposal(doc, { text: "Prefer tabs", scope: "project", projectId: project }, source("s3", "e3"));
	const moved = moveProposal(doc, proposal.id, "proposal", "project", project);
	assert.equal(moved.scope, "global");
	assert.equal(moved.project, undefined);
	assert.equal(moved.source.sessionId, "s3");
	assert.equal(findItem(doc, proposal.id, "proposal", "global", other)?.id, proposal.id);
	const back = moveProposal(doc, proposal.id, "proposal", "global", other);
	assert.equal(back.scope, "project");
	assert.equal(back.project, other);
	const approved = approveProposal(doc, proposal.id, "proposal", "project", other);
	assert.equal(approved.id, proposal.id);
	assert.deepEqual(approved.source, source("s3", "e3"));
	assert.equal(doc.proposals.length, 0);
	assert.equal(findItem(doc, proposal.id, "proposal", "project", other), undefined);
	assert.equal(findItem(doc, proposal.id, "note", "project", other)?.text, "Prefer tabs");

	const corrected = updateItemText(doc, local.id, "note", "project", project, "Corrected fact");
	assert.equal(corrected.text, "Corrected fact");
	assert.equal(corrected.id, local.id);
	assert.deepEqual(corrected.source, source("s1", "e1"));
	assert.equal(corrected.scope, "project");
	assert.equal(corrected.project, project);
	assert.throws(() => updateItemText(doc, local.id, "note", "project", other, "wrong scope"), MemoryError);
	assert.throws(() => moveProposal(doc, local.id, "note", "project", project), MemoryError);
	assert.equal(removeItem(doc, local.id, "note", "project", project).text, "Corrected fact");
	assert.throws(() => removeItem(doc, local.id, "note", "project", project), MemoryError);
});

test("record limits bound notes and pending proposals", () => {
	const doc: MemoryDocument = { version: 1, notes: [], proposals: [] };
	const project = projectKey("/tmp/project-a");
	for (let i = 0; i < MAX_NOTES; i++) addNote(doc, { text: `note ${i}`, scope: "global" }, source());
	assert.throws(() => addNote(doc, { text: "overflow", scope: "global" }, source()), /limit reached/);
	for (let i = 0; i < MAX_PROPOSALS; i++) addProposal(doc, { text: `proposal ${i}`, scope: "global" }, source());
	assert.throws(() => addProposal(doc, { text: "overflow", scope: "global" }, source()), /limit reached/);
	assert.equal(new Set([...doc.notes, ...doc.proposals].map(item => item.id)).size, MAX_NOTES + MAX_PROPOSALS);
	// Existing notes stay untouched when a proposal limit rejects a new one.
	assert.equal(doc.proposals.at(-1)?.text, `proposal ${MAX_PROPOSALS - 1}`);
	assert.ok(projectKey("/tmp/project-a"));
});

test("load and save roundtrip and reject malformed documents without overwriting", (t) => {
	const path = tempFile(t);
	assert.deepEqual(loadMemory(path), { version: 1, notes: [], proposals: [] });
	const doc = loadMemory(path);
	const project = projectKey("/tmp/project-a");
	const note = addNote(doc, { text: "A note", scope: "project", projectId: project }, source());
	const proposal = addProposal(doc, { text: "A proposal", scope: "global" }, source("s2", "e2"));
	saveMemory(doc, path);
	const loaded = loadMemory(path);
	assert.deepEqual(loaded, { version: 1, notes: [note], proposals: [proposal] });
	assert.deepEqual(validateDocument(loaded), loaded);
	const rawText = readFileSync(path, "utf8");
	assert.equal(rawText.includes("/tmp/project-a"), false);
	assert.equal(rawText.includes("project-a"), false);
	assert.ok(existsSync(path));

	const invalidWrites: unknown[] = [
		{ version: 2, notes: [], proposals: [] },
		{ version: 1, notes: [], proposals: [], extra: true },
		{ version: 1, notes: [{ ...note, scope: "global" }], proposals: [] },
		{ version: 1, notes: [{ ...note, project: undefined }], proposals: [] },
		{ version: 1, notes: [{ ...note, source: { sessionId: "s", entryId: "e", path: "/tmp" } }], proposals: [] },
		{ version: 1, notes: [{ ...note, project: "f".repeat(64), scope: "global" }], proposals: [] },
		{ version: 1, notes: [note, { ...note }], proposals: [] },
		{ version: 1, notes: [{ ...note, text: " trailing " }], proposals: [] },
		{ version: 1, notes: "not-array", proposals: [] },
	];
	const before = readFileSync(path, "utf8");
	for (const value of invalidWrites) {
		writeFileSync(path, JSON.stringify(value));
		assert.throws(() => loadMemory(path), MemoryError);
	}
	writeFileSync(path, "{broken");
	assert.throws(() => loadMemory(path), /invalid or unreadable/);
	writeFileSync(path, before);
	assert.throws(() => saveMemory({ version: 1, notes: [note], proposals: [proposal, proposal] } as never, path), MemoryError);
	assert.equal(readFileSync(path, "utf8"), before);
});
