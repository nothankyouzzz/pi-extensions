import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";

export type MemoryScope = "project" | "global";
export type MemoryKind = "note" | "proposal";

export interface MemorySource {
	sessionId: string;
	entryId: string | null;
}

export interface MemoryRecord {
	id: string;
	text: string;
	scope: MemoryScope;
	project?: string;
	source: MemorySource;
	createdAt: string;
}

export type MemoryNote = MemoryRecord;
export type MemoryProposal = MemoryRecord;

export interface MemoryDocument {
	version: 1;
	notes: MemoryNote[];
	proposals: MemoryProposal[];
}

export interface MemoryItem extends MemoryRecord {
	kind: MemoryKind;
}

export class MemoryError extends Error {}

export const MAX_TEXT = 4000;
export const MAX_NOTES = 200;
export const MAX_PROPOSALS = 50;

const STABLE_ID = /^[^\s\x00-\x1f\x7f]{1,128}$/u;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_KEY = /^[a-f0-9]{64}$/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const RECORD_KEYS = new Set(["id", "text", "scope", "project", "source", "createdAt"]);

export function memoryFile() {
	return join(getAgentDir(), "memory.json");
}

/** A stable, non-reversible key so local grouping never stores project paths. */
export function projectKey(cwd: string) {
	if (typeof cwd !== "string" || !cwd.trim()) throw new MemoryError("A project working directory is required.");
	return createHash("sha256").update(resolve(cwd)).digest("hex");
}

export function cleanText(value: unknown, label = "Memory"): string {
	if (typeof value !== "string") throw new MemoryError(`${label} text must be a string.`);
	const text = value.replace(/\r\n?/g, "\n").trim();
	if (!text) throw new MemoryError(`${label} text must not be blank.`);
	if (text.length > MAX_TEXT) throw new MemoryError(`${label} text must be at most ${MAX_TEXT} characters.`);
	if (CONTROL.test(text)) throw new MemoryError(`${label} text contains control characters.`);
	return text;
}

export function validateSource(value: unknown): MemorySource {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new MemoryError("Invalid memory source.");
	const raw = value as Record<string, unknown>;
	for (const key of Object.keys(raw)) if (key !== "sessionId" && key !== "entryId") throw new MemoryError("Invalid memory source.");
	if (typeof raw.sessionId !== "string" || !STABLE_ID.test(raw.sessionId)) throw new MemoryError("Invalid source session id.");
	if (raw.entryId !== null && (typeof raw.entryId !== "string" || !STABLE_ID.test(raw.entryId))) {
		throw new MemoryError("Invalid source entry id.");
	}
	return { sessionId: raw.sessionId, entryId: raw.entryId };
}

function validateRecord(value: unknown, kind: MemoryKind, seen: Set<string>): MemoryRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new MemoryError(`Invalid ${kind} record.`);
	const raw = value as Record<string, unknown>;
	for (const key of Object.keys(raw)) if (!RECORD_KEYS.has(key)) throw new MemoryError(`Unknown ${kind} field.`);
	if (typeof raw.id !== "string" || !RECORD_ID.test(raw.id) || seen.has(raw.id)) throw new MemoryError("Invalid or duplicate memory id.");
	const label = kind === "note" ? "Memory" : "Proposal";
	const text = cleanText(raw.text, label);
	if (text !== raw.text) throw new MemoryError(`Unnormalized ${kind} text.`);
	if (raw.scope !== "project" && raw.scope !== "global") throw new MemoryError("Invalid memory scope.");
	if (raw.scope === "project") {
		if (typeof raw.project !== "string" || !PROJECT_KEY.test(raw.project)) throw new MemoryError("Invalid project scope.");
	} else if (raw.project !== undefined) {
		throw new MemoryError("Global memory must not carry a project scope.");
	}
	const source = validateSource(raw.source);
	if (typeof raw.createdAt !== "string" || raw.createdAt.length > 64 || !Number.isFinite(Date.parse(raw.createdAt))) {
		throw new MemoryError("Invalid memory timestamp.");
	}
	seen.add(raw.id);
	return {
		id: raw.id, text, scope: raw.scope,
		...(raw.scope === "project" ? { project: raw.project as string } : {}),
		source, createdAt: raw.createdAt,
	};
}

export function validateDocument(value: unknown): MemoryDocument {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new MemoryError("Expected a memory document.");
	const raw = value as Record<string, unknown>;
	for (const key of Object.keys(raw)) if (key !== "version" && key !== "notes" && key !== "proposals") throw new MemoryError("Unknown memory field.");
	if (raw.version !== 1) throw new MemoryError("Unsupported memory document version.");
	if (!Array.isArray(raw.notes) || raw.notes.length > MAX_NOTES) throw new MemoryError("Invalid memory notes.");
	if (!Array.isArray(raw.proposals) || raw.proposals.length > MAX_PROPOSALS) throw new MemoryError("Invalid memory proposals.");
	const seen = new Set<string>();
	const notes = raw.notes.map(record => validateRecord(record, "note", seen));
	const proposals = raw.proposals.map(record => validateRecord(record, "proposal", seen));
	return { version: 1, notes, proposals };
}

export function loadMemory(path = memoryFile()): MemoryDocument {
	let raw: unknown;
	try {
		raw = readPreferencesFile(path);
	} catch {
		throw new MemoryError("Memory storage is invalid or unreadable.");
	}
	if (raw === undefined) return { version: 1, notes: [], proposals: [] };
	return validateDocument(raw);
}

export function saveMemory(doc: MemoryDocument, path = memoryFile()): void {
	const valid = validateDocument(doc);
	try {
		writePreferencesFile(path, valid);
	} catch {
		throw new MemoryError("Could not save memory storage.");
	}
}

function newId(doc: MemoryDocument) {
	const taken = new Set([...doc.notes, ...doc.proposals].map(record => record.id));
	for (;;) {
		const id = randomBytes(4).toString("hex");
		if (!taken.has(id)) return id;
	}
}

function visible(record: MemoryRecord, scope: MemoryScope, projectId: string) {
	return record.scope === scope && (scope === "global" || record.project === projectId);
}

function checkProject(scope: MemoryScope, projectId?: string) {
	if (scope === "project" && (typeof projectId !== "string" || !PROJECT_KEY.test(projectId))) {
		throw new MemoryError("A valid project scope is required.");
	}
}

export function itemsFor(doc: MemoryDocument, scope: MemoryScope, projectId: string): MemoryItem[] {
	return [
		...doc.proposals.filter(record => visible(record, scope, projectId)).reverse().map(record => ({ ...record, source: { ...record.source }, kind: "proposal" as const })),
		...doc.notes.filter(record => visible(record, scope, projectId)).reverse().map(record => ({ ...record, source: { ...record.source }, kind: "note" as const })),
	];
}

function addRecord(doc: MemoryDocument, kind: MemoryKind, input: { text: string; scope: MemoryScope; projectId?: string }, source: MemorySource) {
	const label = kind === "note" ? "Memory" : "Proposal";
	const list = kind === "note" ? doc.notes : doc.proposals;
	const limit = kind === "note" ? MAX_NOTES : MAX_PROPOSALS;
	if (list.length >= limit) throw new MemoryError(`${label} limit reached. Delete old entries first.`);
	checkProject(input.scope, input.projectId);
	const record: MemoryRecord = {
		id: newId(doc),
		text: cleanText(input.text, label),
		scope: input.scope,
		...(input.scope === "project" ? { project: input.projectId } : {}),
		source: validateSource(source),
		createdAt: new Date().toISOString(),
	};
	list.push(record);
	return record;
}

export function addNote(doc: MemoryDocument, input: { text: string; scope: MemoryScope; projectId?: string }, source: MemorySource) {
	return addRecord(doc, "note", input, source);
}

export function addProposal(doc: MemoryDocument, input: { text: string; scope: MemoryScope; projectId?: string }, source: MemorySource) {
	return addRecord(doc, "proposal", input, source);
}

export function findItem(doc: MemoryDocument, id: string, kind: MemoryKind, scope: MemoryScope, projectId: string): MemoryRecord | undefined {
	const list = kind === "note" ? doc.notes : doc.proposals;
	return list.find(record => record.id === id && visible(record, scope, projectId));
}

export function removeItem(doc: MemoryDocument, id: string, kind: MemoryKind, scope: MemoryScope, projectId: string) {
	const list = kind === "note" ? doc.notes : doc.proposals;
	const index = list.findIndex(record => record.id === id && visible(record, scope, projectId));
	if (index < 0) throw new MemoryError(`${kind === "note" ? "Memory" : "Proposal"} not found in this scope.`);
	return list.splice(index, 1)[0]!;
}

export function updateItemText(doc: MemoryDocument, id: string, kind: MemoryKind, scope: MemoryScope, projectId: string, text: string) {
	const record = findItem(doc, id, kind, scope, projectId);
	if (!record) throw new MemoryError(`${kind === "note" ? "Memory" : "Proposal"} not found in this scope.`);
	record.text = cleanText(text, kind === "note" ? "Memory" : "Proposal");
	return record;
}

/** Flip a pending proposal between project and global without approving it. */
export function moveProposal(doc: MemoryDocument, id: string, kind: MemoryKind, scope: MemoryScope, projectId: string) {
	if (kind !== "proposal") throw new MemoryError("Only pending proposals change scope.");
	const proposal = findItem(doc, id, kind, scope, projectId);
	if (!proposal) throw new MemoryError("Proposal not found in this scope.");
	const next: MemoryScope = proposal.scope === "project" ? "global" : "project";
	if (next === "project") {
		checkProject(next, projectId);
		proposal.scope = "project";
		proposal.project = projectId;
	} else {
		proposal.scope = "global";
		delete proposal.project;
	}
	return proposal;
}

export function approveProposal(doc: MemoryDocument, id: string, kind: MemoryKind, scope: MemoryScope, projectId: string) {
	if (kind !== "proposal") throw new MemoryError("Select a pending proposal to approve.");
	if (doc.notes.length >= MAX_NOTES) throw new MemoryError("Memory limit reached. Delete an old memory first.");
	const proposal = findItem(doc, id, kind, scope, projectId);
	if (!proposal) throw new MemoryError("Proposal not found in this scope.");
	const index = doc.proposals.indexOf(proposal);
	doc.proposals.splice(index, 1);
	const note: MemoryNote = { ...proposal, source: { ...proposal.source } };
	doc.notes.push(note);
	return note;
}
