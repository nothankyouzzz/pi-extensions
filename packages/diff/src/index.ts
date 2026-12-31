import { truncateHead, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { service, sessionGuard, toolResult, choices as profileChoices, offerSettings, offOn, showError, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { isWorker, type ArtifactRef } from "@nothankyouzzz/pi-contracts";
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
	scope: Type.Optional(StringEnum(["git", "request", "session"])),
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
	artifact?: ArtifactRef;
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

function summaryResult(mode: ModeChanges, text: string, details: Partial<ChangeSummaryDetails> = {}, patch?: string) {
	const metadata = {
		mode: mode.mode, available: mode.available, files: mode.total,
		additions: mode.additions, deletions: mode.deletions, untracked: mode.untracked, binary: mode.binary,
		patchIncluded: false, patchTruncated: false, ...details,
	} satisfies ChangeSummaryDetails;
	return toolResult(text, { ...metadata, paths: mode.files.map(f => ({ path: f.path, status: f.status })),
		complete: mode.complete && !mode.truncated, ...(patch !== undefined && { patch }) }, metadata);
}

function unavailable(mode: Mode, text: string) {
	const details = emptyDetails(mode);
	return toolResult(text, { ...details, reason: text }, details);
}

const outputSchema = Type.Object({ available: Type.Boolean(), mode: Type.Optional(Type.String()), scope: Type.Optional(Type.String()),
	files: Type.Optional(Type.Integer()), additions: Type.Optional(Type.Integer()), deletions: Type.Optional(Type.Integer()),
	paths: Type.Optional(Type.Array(Type.Object({ path: Type.String(), status: Type.String() }))),
	artifact: Type.Optional(Type.Object({ id: Type.String(), bytes: Type.Integer(), truncated: Type.Boolean() })),
	patch: Type.Optional(Type.String()), complete: Type.Optional(Type.Boolean()), reason: Type.Optional(Type.String()),
	records: Type.Optional(Type.Array(Type.Object({ path: Type.String(), request: Type.Integer(), turn: Type.Integer(),
		tool: Type.String(), current: Type.Boolean(), created: Type.Boolean(), patch: Type.Optional(Type.String()) }))),
});

function createTool(pi: ExtensionAPI) {
	const capture = sessionGuard(pi);
	const tool: ToolDefinition<typeof toolParameters> = {
		name: "change_summary",
		label: "Change Summary",
		description: "Git counts and optional file patch by mode. For opted-in Rewind edits instead, scope=request (last captured user request) or session. These are observations, not proof of authorship.",
		promptSnippet: "Summarize current Git changes or inspect one changed file's patch",
		promptGuidelines: [
			"change_summary reports the current working tree, staged index or branch; do not describe those changes as authored by the agent unless the session record supports it.",
		],
		parameters: toolParameters, outputSchema,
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
				return unavailable(modeId, "Cancelled.");
			}
			if (requested.scope && requested.scope !== "git") {
				if (requested.mode) throw new Error("mode is for Git changes only.");
				const review = service(pi, "pi.changes.review.v1");
				if (!review) throw new Error("Install pi-rewind and enable /rewind on before editing.");
				const guard = capture(ctx);
				if (!guard || !ctx.tools.some(t => t.name === "read")) throw new Error("Captured edits require read access.");
				const records = await review(ctx.cwd, requested.scope, requestedPath);
				signal?.throwIfAborted();
				if (!guard.current() || !isTrusted(ctx)) throw new Error("Workspace changed.");
				const lines = records.map(c => `Request ${c.request} · turn ${c.turn} · ${c.tool} · ${plainLine(c.path)}${c.current ? "" : " (no longer current)"}` +
					(c.patch !== undefined ? "\n" + c.patch + (c.truncated ? "\n[Truncated]" : "") : ""));
				const text = boundOutput(["Captured edits only; excludes shell and worker effects. Not proof of authorship.", ...lines].join("\n"));
				return toolResult(text, { available: true, scope: requested.scope, records }, undefined);
			}
			const snapshot = await scanChanges(ctx.cwd, { signal });
			if (!snapshot.ok) {
				if (snapshot.kind === "cancelled") {
					return unavailable(modeId, "Cancelled.");
				}
				const text = plainLine(snapshot.reason);
				return unavailable(modeId, text);
			}
			const mode = snapshot.modes[modeId];
			if (!mode.available) {
				const text = modeSummaryText(mode);
				return summaryResult(mode, text);
			}
			let chosen: ChangedFile | undefined;
			let patch: PatchResult | undefined;
			let artifact: ArtifactRef | undefined;
			if (requestedPath !== undefined) {
				chosen = mode.files.find(file => file.path === requestedPath);
				if (!chosen) {
					const suffix = mode.truncated ? " The displayed change list is limited; choose a path that appears in the summary." : "";
					throw new Error(`No changed file matches ${plainLine(requested.path ?? requestedPath)} in ${plainLine(mode.label)}.${suffix}`);
				}
				const sink = service(pi, "pi.artifacts.capture.v1")?.("change_summary");
				patch = await loadPatch(snapshot.repo, mode.mode, chosen, sink ? { signal } : {
					signal, maxBytes: TOOL_PATCH_MAX_BYTES, maxLines: TOOL_PATCH_MAX_LINES,
				});
				if (signal?.aborted || patch.reason === "Cancelled.") {
					return unavailable(modeId, "Cancelled.");
				}
				if (!patch.ok) throw new Error(patch.reason ?? "Could not load this patch.");
				if (sink) {
					const head = truncateHead(patch.text, { maxBytes: TOOL_PATCH_MAX_BYTES, maxLines: TOOL_PATCH_MAX_LINES });
					if (head.truncated || patch.truncated) {
						sink.append(patch.text);
						artifact = sink.finish(patch.truncated);
						patch = { ...patch, text: head.content, truncated: true };
					} else sink.discard();
				}
			}
			let text = modeSummaryText(mode);
			if (chosen && patch) {
				const safe = safeDiffText(patch.text).replace(/\n+$/, "");
				text += `\n\n--- Patch: ${plainLine(chosen.path)} ---\n${safe.trim() ? safe : "(No textual diff.)"}`;
				if (patch.truncated) {
					text += artifact ? "\n[Patch truncated · artifact " + artifact.id + "]" : "\n[Patch truncated at the tool output limit. Use /diff in Pi for the full file patch.]";
				}
			}
			return summaryResult(mode, boundOutput(text), chosen ? {
				path: chosen.path,
				patchIncluded: true,
				patchTruncated: patch?.truncated === true,
				...(artifact && { artifact }),
			} : {}, patch && safeDiffText(patch.text));
		},
	};
	return tool;
}

const captured = ["request", "session", "last"];
const choices = [...MODES, ...captured, "text"];
const usage = `/diff [${choices.join("|")}]`;

function createCommand(pi: ExtensionAPI) {
	const prefs = profileChoices("diff", { details: offOn });
	offerSettings(pi, { id: "diff", category: "ui", items: () => [
		prefs.item("details", "Diff outline", "Open patches with file details and hunk index. Press i to toggle within a patch."),
	] });
	return {
		description: `Review Git changes: working tree, staged or branch vs base (${usage})`,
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
			if (captured.includes(arg)) {
				const review = findActivityPanel(pi, "edits");
				if (!review) return output(ctx, "Install pi-rewind and opt in with /rewind on before editing.", "warning");
				return review(ctx, arg);
			}
			const requested = arg && !textOnly ? MODES.find(mode => mode === arg) : "working";
			if (!requested) return output(ctx, `Usage: ${usage}`, "warning");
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
	pi.registerTool(createTool(pi));
}

export type { ChangeSnapshotOk };
