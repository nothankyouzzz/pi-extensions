import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { choices as profileChoices, offerSettings, offOn, showError, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { findActivityPanel } from "@nothankyouzzz/pi-contracts/activity";
import { selectionPicker } from "@nothankyouzzz/pi-contracts/selection";
import { askSideQuestion } from "@nothankyouzzz/pi-contracts/side";
import { type Static, Type } from "typebox";
import { boundOutput, modeSummaryText } from "./format.ts";
import {
	MODES, loadPatch, normalizeRepoPath, safeDiffText, scanChanges,
	type ChangeSnapshotOk, type ChangedFile, type Mode, type ModeChanges, type PatchResult,
} from "./git.ts";
import { createDiffPanel, type DraftRequest } from "./panel.ts";

const TOOL_PATCH_MAX_BYTES = 24 * 1024;
const TOOL_PATCH_MAX_LINES = 600;

// A plain JSON string enum for provider compatibility.
function StringEnum<const T extends string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

const toolParameters = Type.Object({
	mode: Type.Optional(StringEnum(["working", "staged", "branch"])),
	path: Type.Optional(Type.String({
		description: "Repository-relative path of one changed file to include its bounded patch. Must match a file in the requested change list.",
	})),
}, { additionalProperties: false });

type ToolInput = Static<typeof toolParameters>;

interface ChangeSummaryDetails {
	mode: Mode;
	available: boolean;
	files: number;
	additions: number;
	deletions: number;
	untracked: number;
	binary: number;
	path?: string;
	patchIncluded: boolean;
	patchTruncated: boolean;
}

function emptyDetails(mode: Mode): ChangeSummaryDetails {
	return {
		mode, available: false, files: 0, additions: 0, deletions: 0, untracked: 0, binary: 0,
		patchIncluded: false, patchTruncated: false,
	};
}

function isTrusted(ctx: Pick<ExtensionContext, "isProjectTrusted">): boolean {
	try {
		return typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
	} catch {
		return false;
	}
}

function output(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error") {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

function summaryResult(mode: ModeChanges, text: string, details: Partial<ChangeSummaryDetails> = {}) {
	return {
		content: [{ type: "text" as const, text }],
		details: {
			mode: mode.mode,
			available: mode.available,
			files: mode.total,
			additions: mode.additions,
			deletions: mode.deletions,
			untracked: mode.untracked,
			binary: mode.binary,
			patchIncluded: false,
			patchTruncated: false,
			...details,
		} satisfies ChangeSummaryDetails,
	};
}

const tool: ToolDefinition<typeof toolParameters, ChangeSummaryDetails> = {
	name: "change_summary",
	label: "Change Summary",
	description: "Read-only summary of current Git changes: file change counts for the working tree (staged, unstaged and untracked), the staged index, or the current branch against a base branch. Optionally include a bounded patch for one changed file by repository-relative path. Working tree changes are not attributed to the agent.",
	promptSnippet: "Summarize current Git changes or inspect one changed file's patch",
	promptGuidelines: [
		"Use change_summary when the user asks what has changed in the repository or asks to see one changed file's diff.",
		"change_summary reports the current working tree, staged index or branch; do not describe those changes as authored by the agent unless the session record supports it.",
	],
	parameters: toolParameters,
	async execute(_id, args: ToolInput, signal, _update, ctx) {
		if (!isTrusted(ctx)) throw new Error("Trust this project in Pi before inspecting Git changes.");
		const requested = (args ?? {}) as ToolInput;
		if (requested.mode !== undefined && !(MODES as readonly string[]).includes(requested.mode)) {
			throw new Error("mode must be working, staged or branch.");
		}
		const modeId: Mode = requested.mode ?? "working";
		let requestedPath: string | undefined;
		if (requested.path !== undefined) {
			if (typeof requested.path !== "string" || !requested.path) {
				throw new Error("path must be a repository-relative path from the change list.");
			}
			requestedPath = normalizeRepoPath(requested.path);
			if (!requestedPath) {
				throw new Error("Use a repository-relative path without absolute prefixes or '..' segments.");
			}
		}
		if (signal?.aborted) {
			return { content: [{ type: "text", text: "Cancelled." }], details: emptyDetails(modeId) };
		}
		const snapshot = await scanChanges(ctx.cwd, { signal });
		if (!snapshot.ok) {
			if (snapshot.kind === "cancelled") {
				return { content: [{ type: "text", text: "Cancelled." }], details: emptyDetails(modeId) };
			}
			const text = plainLine(snapshot.reason);
			return {
				content: [{ type: "text", text }],
				details: emptyDetails(modeId),
			};
		}
		const mode = snapshot.modes[modeId];
		if (!mode.available) {
			const text = modeSummaryText(mode);
			return summaryResult(mode, text);
		}
		let chosen: ChangedFile | undefined;
		let patch: PatchResult | undefined;
		if (requestedPath !== undefined) {
			chosen = mode.files.find(file => file.path === requestedPath);
			if (!chosen) {
				const suffix = mode.truncated ? " The displayed change list is limited; choose a path that appears in the summary." : "";
				throw new Error(`No changed file matches ${plainLine(requested.path ?? requestedPath)} in ${plainLine(mode.label)}.${suffix}`);
			}
			patch = await loadPatch(snapshot.repo, mode.mode, chosen, {
				signal, maxBytes: TOOL_PATCH_MAX_BYTES, maxLines: TOOL_PATCH_MAX_LINES,
			});
			if (signal?.aborted || patch.reason === "Cancelled.") {
				return { content: [{ type: "text", text: "Cancelled." }], details: emptyDetails(modeId) };
			}
			if (!patch.ok) throw new Error(patch.reason ?? "Could not load this patch.");
		}
		let text = modeSummaryText(mode);
		if (chosen && patch) {
			const safe = safeDiffText(patch.text).replace(/\n+$/, "");
			text += `\n\n--- Patch: ${plainLine(chosen.path)} ---\n${safe.trim() ? safe : "(No textual diff.)"}`;
			if (patch.truncated) {
				text += "\n[Patch truncated at the tool output limit. Use /diff in Pi for the full file patch.]";
			}
		}
		return summaryResult(mode, boundOutput(text), chosen ? {
			path: chosen.path,
			patchIncluded: true,
			patchTruncated: patch?.truncated === true,
		} : {});
	},
};

const choices = [...MODES, "session", "last", "text"];

function createCommand(pi: ExtensionAPI) {
	const prefs = profileChoices("diff", { details: offOn });
	offerSettings(pi, { id: "diff", category: "ui", items: () => [
		prefs.item("details", "Diff outline", "Open patches with file details and hunk index. Press i to toggle within a patch."),
	] });
	return {
		description: "Review Git changes: working tree, staged or branch vs base (/diff [working|staged|branch|session|last|text])",
		getArgumentCompletions(prefix: string) {
			const arg = prefix.trim().toLowerCase();
			if (!arg) return choices.map(value => ({ value, label: value }));
			if (choices.includes(arg)) return null;
			const matches = choices.filter(value => value.startsWith(arg));
			return matches.length ? matches.map(value => ({ value, label: value })) : null;
		},
		async handler(args: string, ctx: ExtensionCommandContext) {
			const arg = args.trim().toLowerCase();
			const textOnly = arg === "text";
			if (arg === "last" || arg === "session") {
				const review = findActivityPanel(pi, "edits");
				if (!review) return output(ctx, "Install pi-rewind and opt in with /rewind on before editing.", "warning");
				return review(ctx, arg);
			}
			const requested = arg && !textOnly ? MODES.find(mode => mode === arg) : "working";
			if (!requested) return output(ctx, "Usage: /diff [working|staged|branch|session|last|text]", "warning");
			if (!isTrusted(ctx)) {
				return output(ctx, "Trust this project in Pi before reviewing Git changes.", "warning");
			}
			const snapshot = await scanChanges(ctx.cwd, { signal: ctx.signal });
			if (!snapshot.ok) {
				if (snapshot.kind === "cancelled") return output(ctx, "Cancelled.", "info");
				if (snapshot.kind !== "not-repo" && ctx.mode === "tui" && ctx.hasUI && !textOnly) {
					return showError(ctx, { title: "Diff unavailable", summary: "Could not inspect Git changes.",
						recovery: "Check Git access with git status, then retry /diff.", error: snapshot.reason });
				}
				return output(ctx, plainLine(snapshot.reason), snapshot.kind === "not-repo" ? "warning" : "error");
			}
			const initialMode: Mode = requested;
			const mode = snapshot.modes[initialMode];
			if (ctx.mode !== "tui" || !ctx.hasUI || textOnly) {
				return output(ctx, modeSummaryText(mode), mode.available ? "info" : "warning");
			}
			const picker = selectionPicker(pi);
			const result = await ctx.ui.custom<DraftRequest | undefined>((tui, theme, keys, done) =>
				createDiffPanel(snapshot, initialMode, {
					showDetails: prefs.get("details") === "On",
					canSelect: !!picker,
					theme,
					keys,
					height: () => Math.max(1, tui.terminal.rows - 2),
					redraw: () => tui.requestRender(),
					close: done,
				}), { overlay: true, overlayOptions: { anchor: "center", width: 100, margin: 1 } });
			if (result?.type === "select") return picker?.(ctx, result);
			if (result?.type === "draft") {
				// Prefer a side editor when available; either path only fills an editor and never sends.
				let handled = false;
				if (typeof pi.events?.emit === "function") {
					try {
						handled = await askSideQuestion(pi, ctx, result.text);
					} catch {
						handled = false;
					}
				}
				if (!handled) {
					const draft = ctx.ui.getEditorText();
					ctx.ui.setEditorText(draft ? draft + "\n\n" + result.text : result.text);
				}
			}
		},
	};
}

export default function diff(pi: ExtensionAPI) {
	if (isWorker()) return;
	pi.registerCommand("diff", createCommand(pi));
	pi.registerTool(tool);
}

export type { ChangeSnapshotOk };
