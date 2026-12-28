import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerSettings, plainLine, sessionTool } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { Type } from "typebox";
import { createMemoryBrowser, type MemoryBrowserAction, type MemoryBrowserComponent } from "./browser.ts";
import {
	addNote, addProposal, approveProposal, cleanText, findItem, itemsFor, loadMemory,
	moveProposal, MemoryError, projectKey, removeItem, saveMemory, updateItemText, validateSource,
	type MemoryDocument, type MemoryScope, type MemorySource,
} from "./store.ts";

export { memoryFile } from "./store.ts";

const USAGE = "Usage: /memory [--global] | /memory add [--global] [text] | /memory correct [--global] <id> [text] | /memory delete [--global] <id> | /memory use [--global] <id>";

export const proposeParameters = Type.Object({
	text: Type.String({
		minLength: 1,
		maxLength: 4000,
		description: "Proposed note for the user to review. Never include secrets, credentials, private keys or file paths.",
	}),
}, { additionalProperties: false });

export interface SessionInfo { project: string; source: MemorySource; }

function output(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(message + "\n");
	else process.stderr.write(message + "\n");
}

function errorMessage(error: unknown) {
	return error instanceof MemoryError ? error.message : "The memory operation failed.";
}

function sessionInfo(ctx: ExtensionContext): SessionInfo {
	const sm = ctx.sessionManager;
	return {
		project: projectKey(sm.getCwd()),
		source: validateSource({ sessionId: sm.getSessionId(), entryId: sm.getLeafId() ?? null }),
	};
}

function splitVerb(input: string) {
	const match = input.match(/^(\S+)(?:\s+([\s\S]*))?$/);
	return { verb: match?.[1] ?? "", rest: match?.[2]?.trim() ?? "" };
}

function consumeScope(input: string, fallback: MemoryScope) {
	const match = input.match(/^--(global|project)(?:\s+|$)/);
	if (!match) return { scope: fallback, rest: input };
	return { scope: match[1] as MemoryScope, rest: input.slice(match[0].length).trim() };
}

// Re-read after a user dialog: never approve or overwrite a different revision.
function unchanged(doc: MemoryDocument) {
	if (JSON.stringify(loadMemory()) !== JSON.stringify(doc)) {
		throw new MemoryError("Memory changed during review. Reopen /memory before making changes.");
	}
}

// A dialog may outlive a branch or project switch; keep scope and source bound to the review.
function requireSession(ctx: ExtensionContext, expected: SessionInfo) {
	const current = sessionInfo(ctx);
	if (current.project !== expected.project || current.source.sessionId !== expected.source.sessionId ||
		current.source.entryId !== expected.source.entryId) {
		throw new MemoryError("The session changed during review. Reopen /memory before making changes.");
	}
}

function joinDraft(current: string, note: string) {
	if (!current || !note) return current + note;
	return current.endsWith("\n") || note.startsWith("\n") ? current + note : `${current}\n${note}`;
}

export function textReport(doc: MemoryDocument, scope: MemoryScope, project: string) {
	const items = itemsFor(doc, scope, project);
	const pending = items.filter(item => item.kind === "proposal").length;
	const notes = items.length - pending;
	const lines = [`Memory · ${scope === "project" ? "Project" : "Global"} · ${notes} ${notes === 1 ? "note" : "notes"} · ${pending} pending`];
	if (!items.length) {
		lines.push(scope === "project" ? "No project memories or pending proposals." : "No global memories.");
		return lines.join("\n");
	}
	for (const item of items) {
		const text = plainLine(item.text);
		lines.push(`[${item.kind === "proposal" ? "pending" : "note"} ${item.id}] ${text.length > 240 ? text.slice(0, 240) + "…" : text}`);
		lines.push(`  source: session ${item.source.sessionId} · entry ${item.source.entryId ?? "none"}`);
	}
	return lines.join("\n");
}

function jsonResult(data: unknown, isError = false) {
	const result: { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean } = {
		content: [{ type: "text", text: JSON.stringify(data) }],
		details: undefined,
	};
	if (isError) result.isError = true;
	return result;
}

export default function memory(pi: ExtensionAPI) {
	if (isWorker()) return;

	const proposalAccess = sessionTool(pi, "memory_propose", "Memory proposals",
		"Allow the agent to queue project notes on disk. A person still reviews every note in /memory.");
	let active: MemoryBrowserComponent | undefined;
	let generation = 0;
	const closeActive = () => {
		generation++;
		const current = active;
		active = undefined;
		current?.close();
	};
	pi.on("session_shutdown", closeActive);
	pi.on("session_tree", closeActive);

	async function applyAction(ctx: ExtensionCommandContext, action: MemoryBrowserAction, info: SessionInfo, doc: MemoryDocument) {
		try {
			unchanged(doc);
			requireSession(ctx, info);
			if (action.action === "use") {
				const note = findItem(doc, action.id, "note", action.scope, info.project);
				if (!note) throw new MemoryError("Memory not found in this scope.");
				let current: string;
				try { current = ctx.ui.getEditorText(); } catch { throw new MemoryError("Could not read the editor draft."); }
				try { ctx.ui.setEditorText(joinDraft(current, note.text)); } catch { throw new MemoryError("Could not append to the editor; the draft is unchanged."); }
				return output(ctx, `Appended memory ${note.id} to the draft.`);
			}
			if (action.action === "approve") {
				const note = approveProposal(doc, action.id, action.kind, action.scope, info.project);
				saveMemory(doc);
				return output(ctx, `Approved memory ${note.id} (${note.scope}).`);
			}
			if (action.action === "scope") {
				const proposal = moveProposal(doc, action.id, action.kind, action.scope, info.project);
				saveMemory(doc);
				return output(ctx, `Proposal ${proposal.id} moved to ${proposal.scope}. Still pending review.`);
			}
			if (action.action === "edit") {
				const record = findItem(doc, action.id, action.kind, action.scope, info.project);
				if (!record) throw new MemoryError("Memory not found in this scope.");
				const edited = await ctx.ui.editor(action.kind === "proposal" ? "Correct pending proposal" : "Correct memory", record.text);
				if (edited === undefined) return;
				requireSession(ctx, info);
				const text = cleanText(edited, action.kind === "note" ? "Memory" : "Proposal");
				if (text === record.text) return output(ctx, "Memory unchanged.");
				if (action.kind === "note" && !await ctx.ui.confirm("Save correction?", text)) {
					return output(ctx, "Correction discarded.");
				}
				requireSession(ctx, info);
				unchanged(doc);
				updateItemText(doc, action.id, action.kind, action.scope, info.project, text);
				saveMemory(doc);
				return output(ctx, action.kind === "note"
					? `Corrected memory ${action.id}.`
					: `Proposal ${action.id} updated; still pending review.`);
			}
			const record = findItem(doc, action.id, action.kind, action.scope, info.project);
			if (!record) throw new MemoryError("Memory not found in this scope.");
			const isNote = action.kind === "note";
			if (!await ctx.ui.confirm(isNote ? "Delete memory?" : "Discard pending proposal?", record.text)) {
				return output(ctx, "Nothing deleted.");
			}
			requireSession(ctx, info);
			unchanged(doc);
			removeItem(doc, action.id, action.kind, action.scope, info.project);
			saveMemory(doc);
			return output(ctx, isNote ? `Deleted memory ${action.id}.` : `Discarded proposal ${action.id}.`);
		} catch (error) {
			output(ctx, errorMessage(error), "error");
		}
	}

	async function openMemory(ctx: ExtensionCommandContext, initialScope: MemoryScope) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			try {
				const info = sessionInfo(ctx);
				output(ctx, textReport(loadMemory(), initialScope, info.project));
			} catch (error) { output(ctx, errorMessage(error), "error"); }
			return;
		}
		if (active) return output(ctx, "A memory browser is already open.", "warning");
		let doc: MemoryDocument, info: SessionInfo;
		try { doc = loadMemory(); info = sessionInfo(ctx); } catch (error) { return output(ctx, errorMessage(error), "error"); }
		const groups = {
			project: itemsFor(doc, "project", info.project),
			global: itemsFor(doc, "global", info.project),
		};
		const openedGeneration = generation;
		let opened: MemoryBrowserComponent | undefined;
		let result: MemoryBrowserAction | undefined;
		try {
			result = await ctx.ui.custom<MemoryBrowserAction | undefined>((tui, theme, keys, done) => {
				const component = createMemoryBrowser(groups, initialScope, {
					theme, keys,
					height: () => Math.max(1, tui.terminal.rows - 2),
					redraw: () => tui.requestRender(),
					close: value => {
						if (active === component) active = undefined;
						done(value);
					},
				});
				opened = component;
				active = component;
				return component;
			}, { overlay: true, overlayOptions: () => ({ anchor: "center", width: 96, margin: 1 }) });
		} catch (error) {
			return output(ctx, errorMessage(error), "error");
		} finally {
			if (active === opened) active = undefined;
		}
		if (openedGeneration !== generation || !result) return;
		await applyAction(ctx, result, info, doc);
	}

	async function addCommand(ctx: ExtensionCommandContext, scope: MemoryScope, rawText: string) {
		if (ctx.mode !== "tui" || !ctx.hasUI) return output(ctx, "Saving a memory requires interactive Pi confirmation.", "warning");
		try {
			const info = sessionInfo(ctx);
			let draft = rawText;
			if (!draft) {
				const edited = await ctx.ui.editor(`New ${scope} memory`, "");
				if (edited === undefined) return output(ctx, "Memory not saved.");
				draft = edited;
			}
			requireSession(ctx, info);
			const text = cleanText(draft, "Memory");
			loadMemory();
			if (!await ctx.ui.confirm(`Save ${scope} memory?`, text)) return output(ctx, "Memory not saved.");
			requireSession(ctx, info);
			const doc = loadMemory();
			const note = addNote(doc, { text, scope, ...(scope === "project" ? { projectId: info.project } : {}) }, info.source);
			saveMemory(doc);
			output(ctx, `Saved ${scope} memory ${note.id}.`);
		} catch (error) {
			output(ctx, errorMessage(error), "error");
		}
	}

	async function correctCommand(ctx: ExtensionCommandContext, scope: MemoryScope, input: string) {
		const { verb: id, rest: given } = splitVerb(input);
		if (!id) return output(ctx, USAGE, "warning");
		if (ctx.mode !== "tui" || !ctx.hasUI) return output(ctx, "Correcting a memory requires interactive Pi.", "warning");
		try {
			const info = sessionInfo(ctx);
			const doc = loadMemory();
			const record = findItem(doc, id, "note", scope, info.project);
			if (!record) throw new MemoryError("Memory not found in this scope.");
			let value = given;
			if (!value) {
				const edited = await ctx.ui.editor(`Correct ${scope} memory`, record.text);
				if (edited === undefined) return output(ctx, "Memory unchanged.");
				requireSession(ctx, info);
				value = edited;
			}
			const text = cleanText(value, "Memory");
			if (text === record.text) return output(ctx, "Memory unchanged.");
			if (!await ctx.ui.confirm("Save correction?", text)) return output(ctx, "Correction discarded.");
			requireSession(ctx, info);
			unchanged(doc);
			updateItemText(doc, id, "note", scope, info.project, text);
			saveMemory(doc);
			output(ctx, `Corrected memory ${id}.`);
		} catch (error) {
			output(ctx, errorMessage(error), "error");
		}
	}

	async function deleteCommand(ctx: ExtensionCommandContext, scope: MemoryScope, input: string) {
		const { verb: id, rest: extra } = splitVerb(input);
		if (!id || extra) return output(ctx, USAGE, "warning");
		if (ctx.mode !== "tui" || !ctx.hasUI) return output(ctx, "Deleting a memory requires interactive Pi confirmation.", "warning");
		try {
			const info = sessionInfo(ctx);
			const doc = loadMemory();
			const record = findItem(doc, id, "note", scope, info.project);
			if (!record) throw new MemoryError("Memory not found in this scope.");
			if (!await ctx.ui.confirm("Delete memory?", record.text)) return output(ctx, "Nothing deleted.");
			requireSession(ctx, info);
			unchanged(doc);
			removeItem(doc, id, "note", scope, info.project);
			saveMemory(doc);
			output(ctx, `Deleted memory ${id}.`);
		} catch (error) {
			output(ctx, errorMessage(error), "error");
		}
	}

	async function useCommand(ctx: ExtensionCommandContext, scope: MemoryScope, input: string) {
		const { verb: id, rest: extra } = splitVerb(input);
		if (!id || extra) return output(ctx, USAGE, "warning");
		if (ctx.mode !== "tui" || !ctx.hasUI) return output(ctx, "Appending a memory to the draft requires interactive Pi.", "warning");
		try {
			const info = sessionInfo(ctx);
			const note = findItem(loadMemory(), id, "note", scope, info.project);
			if (!note) throw new MemoryError("Memory not found in this scope.");
			let current: string;
			try { current = ctx.ui.getEditorText(); } catch { throw new MemoryError("Could not read the editor draft."); }
			try { ctx.ui.setEditorText(joinDraft(current, note.text)); } catch { throw new MemoryError("Could not append to the editor; the draft is unchanged."); }
			output(ctx, `Appended memory ${id} to the draft.`);
		} catch (error) {
			output(ctx, errorMessage(error), "error");
		}
	}

	pi.registerCommand("memory", {
		description: "Review, add, correct, delete or append local memories (/memory [--global]|add|correct|delete|use)",
		async handler(args, ctx) {
			const raw = args.trim();
			const leading = raw.match(/^--(global|project)(?:\s+|$)/);
			const initialScope: MemoryScope = leading ? leading[1] as MemoryScope : "project";
			const rest = leading ? raw.slice(leading[0].length).trim() : raw;
			if (!rest) return openMemory(ctx, initialScope);
			const { verb, rest: after } = splitVerb(rest);
			const scoped = consumeScope(after, initialScope);
			switch (verb) {
				case "list":
					if (scoped.rest) return output(ctx, USAGE, "warning");
					return openMemory(ctx, scoped.scope);
				case "add":
					return addCommand(ctx, scoped.scope, scoped.rest);
				case "correct":
					return correctCommand(ctx, scoped.scope, scoped.rest);
				case "delete":
					return deleteCommand(ctx, scoped.scope, scoped.rest);
				case "use":
					return useCommand(ctx, scoped.scope, scoped.rest);
				default:
					return output(ctx, USAGE, "warning");
			}
		},
	});

	offerSettings(pi, { id: "memory", category: "context", items: () => [proposalAccess()] });

	pi.registerTool<typeof proposeParameters>({
		name: "memory_propose",
		defaultActive: false,
		label: "Propose memory",
		description: "Store an untrusted proposal in the local review queue for /memory. It never approves or recalls a memory or returns other notes. The user must explicitly approve, edit, scope or decline it. Do not include secrets, credentials or file paths.",
		promptSnippet: "Queue a memory proposal for user review",
		promptGuidelines: ["memory_propose only queues a proposal; it never saves or recalls memories and the user must approve it in /memory."],
		parameters: proposeParameters,
		executionMode: "sequential",
		async execute(_callId, input, signal, _onUpdate, ctx) {
			if (signal?.aborted) return jsonResult({ error: "Aborted." }, true);
			try {
				const text = cleanText(input.text, "Proposal");
				const info = sessionInfo(ctx);
				const doc = loadMemory();
				const proposal = addProposal(doc, { text, scope: "project", projectId: info.project }, info.source);
				saveMemory(doc);
				return jsonResult({ status: "queued", id: proposal.id, scope: proposal.scope, review: "Run /memory to review." });
			} catch (error) {
				return jsonResult({ error: errorMessage(error) }, true);
			}
		},
	});
}
