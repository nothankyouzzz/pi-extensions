import {
	copyToClipboard, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type Theme,
} from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { offerSelection } from "@nothankyouzzz/pi-contracts/selection";
import { askSideQuestion } from "@nothankyouzzz/pi-contracts/side";
import { defineShortcuts, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { createSelectionPicker, type PickerComponent, type PickerControls } from "./picker.ts";
import {
	actionTitle, appendSelection, askPrompt, indexMessages, parseCommand, sanitize, selectionFromSource, selectionFromText,
	type TextSelection,
} from "./selection.ts";

export type ActionId = "quote" | "copy" | "ask";

const ACTION_OPTIONS: readonly { id: ActionId; label: string }[] = [
	{ id: "quote", label: "Quote into draft" },
	{ id: "copy", label: "Copy selection" },
	{ id: "ask", label: "Ask in BTW" },
];

export interface ActionsDeps {
	copy?: (text: string) => Promise<void>;
	ask?: (ctx: ExtensionCommandContext, draft: string) => Promise<boolean>;
}

const USAGE = "Usage: /actions [quote|copy|ask|paste] [text]";

function output(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(message + "\n");
	else process.stderr.write(message + "\n");
}

/** RPC getEditorText() returns "", so appending there would overwrite the client's draft. */
function canEditDraft(ctx: ExtensionContext) {
	return ctx.mode === "tui" && ctx.hasUI;
}

function joinDraft(draft: string, prompt: string) {
	return draft ? `${draft}\n\n${prompt}` : prompt;
}

function updateDraft(ctx: ExtensionContext, build: (draft: string) => string): boolean {
	try {
		ctx.ui.setEditorText(build(ctx.ui.getEditorText()));
		return true;
	} catch {
		output(ctx, "Could not update the draft.", "error");
		return false;
	}
}

async function applySelectionAction(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionContext,
	selection: TextSelection,
	action: ActionId,
	deps: ActionsDeps,
	stillValid: () => boolean = () => true,
): Promise<boolean> {
	if (!stillValid()) return false;
	if (action === "copy") {
		try {
			await (deps.copy ?? copyToClipboard)(selection.text);
			if (!stillValid()) return true;
			const unit = selection.text.length === 1 ? "character" : "characters";
			output(ctx, `Copied ${selection.text.length} ${unit}${selection.truncated ? " (truncated)" : ""} to the clipboard.`, "info");
			return true;
		} catch {
			output(ctx, "Copy failed. Nothing was changed.", "error");
			return false;
		}
	}
	if (action === "quote") {
		if (!canEditDraft(ctx)) {
			output(ctx, "Quoting into the existing draft requires interactive TUI mode.", "warning");
			return false;
		}
		if (!updateDraft(ctx, draft => appendSelection(draft, selection))) return false;
		output(ctx, "Quote appended to the draft. Nothing was sent.", "info");
		return true;
	}
	const prompt = askPrompt(selection);
	let handled = false;
	if (ctx.mode === "tui" && ctx.hasUI) {
		try {
			handled = await (deps.ask ?? ((current, draft) => askSideQuestion(pi, current, draft)))(ctx as ExtensionCommandContext, prompt);
		} catch {
			handled = false;
		}
	}
	if (!stillValid()) return false;
	if (handled) return true;
	if (!canEditDraft(ctx)) {
		output(ctx, "BTW is not available and this mode cannot edit the existing draft.", "warning");
		return false;
	}
	if (!updateDraft(ctx, draft => joinDraft(draft, prompt))) return false;
	output(ctx, "BTW is not available; the prompt was appended to the draft. Nothing was sent.", "info");
	return true;
}

async function chooseSelectionAction(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionContext,
	selection: TextSelection,
	deps: ActionsDeps,
	stillValid: () => boolean = () => true,
): Promise<boolean> {
	if (!stillValid()) return false;
	if (!ctx.hasUI) {
		output(ctx, "No UI available to choose an action.", "warning");
		return false;
	}
	let choice: string | undefined;
	try {
		choice = await ctx.ui.select(actionTitle(selection), ACTION_OPTIONS.map(option => option.label));
	} catch {
		return false;
	}
	const option = ACTION_OPTIONS.find(item => item.label === choice);
	if (!option || !stillValid()) return false;
	return applySelectionAction(pi, ctx, selection, option.id, deps, stillValid);
}

export function createActions(pi: ExtensionAPI, deps: ActionsDeps = {}) {
	if (isWorker()) return;
	let active: PickerComponent | undefined;
	let generation = 0;
	let withdrawOffer: (() => void) | undefined;
	const reset = () => {
		generation++;
		const current = active;
		active = undefined;
		current?.close();
	};

	async function openPicker<T>(
		ctx: ExtensionContext,
		build: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: T | undefined) => void) => PickerComponent,
	): Promise<T | undefined> {
		let component: PickerComponent | undefined;
		try {
			return await ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
				const created = build(tui, theme, keys, done);
				component = created;
				active = created;
				return created;
			}, { overlay: true, overlayOptions: () => ({ anchor: "center", width: 100, margin: 1 }) });
		} catch (error) {
			output(ctx, "/actions: " + plainLine(error instanceof Error ? error.message : "Could not open the picker."), "error");
			return undefined;
		} finally {
			if (active === component) active = undefined;
		}
	}

	function controls<T>(
		tui: TUI,
		theme: Theme,
		keys: KeybindingsManager,
		done: (value: T | undefined) => void,
	): PickerControls<T> {
		return {
			theme, keys,
			height: () => Math.max(1, tui.terminal.rows - 2),
			redraw: () => tui.requestRender(),
			close: done,
		};
	}

	async function pickSelection(ctx: ExtensionContext): Promise<TextSelection | undefined> {
		const messages = indexMessages(ctx.sessionManager.getBranch()).reverse();
		if (!messages.length) {
			output(ctx, "No visible user or assistant messages on this branch. Use /actions paste to type or paste text.", "info");
			return;
		}
		return openPicker<TextSelection>(ctx, (tui, theme, keys, done) =>
			createSelectionPicker(messages, controls<TextSelection>(tui, theme, keys, done)));
	}

	async function interactive(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			output(ctx, "Actions picker requires interactive TUI mode. Use /actions quote|copy|ask <text> or /actions paste in other modes.", "warning");
			return;
		}
		const opened = generation;
		const selection = await pickSelection(ctx);
		if (opened !== generation || !selection) return;
		await chooseSelectionAction(pi, ctx, selection, deps, () => opened === generation);
	}

	async function pickDirect(ctx: ExtensionContext, source: TextSelection) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			output(ctx, "Selection picker requires interactive TUI mode.", "warning");
			return;
		}
		const opened = generation;
		const picked = await openPicker<TextSelection>(ctx, (tui, theme, keys, done) =>
			createSelectionPicker([], controls<TextSelection>(tui, theme, keys, done), source));
		if (opened !== generation || !picked) return;
		await chooseSelectionAction(pi, ctx, picked, deps, () => opened === generation);
	}

	function offer() {
		withdrawOffer?.();
		withdrawOffer = offerSelection(pi, async (ctx, source) => {
			const selection = selectionFromSource(source);
			if (!selection) return;
			await pickDirect(ctx, selection);
		});
	}
	offer();
	pi.on("session_start", () => { reset(); offer(); });
	pi.on("session_tree", reset);
	pi.on("session_shutdown", () => { withdrawOffer?.(); withdrawOffer = undefined; reset(); });

	async function runCommand(args: string, ctx: ExtensionCommandContext) {
		const parsed = parseCommand(args);
		if (parsed.kind === "picker") return interactive(ctx);
		if (parsed.kind === "usage") {
			output(ctx, `${USAGE} · use /actions for the message picker.`, "warning");
			return;
		}
		if (parsed.kind === "paste") {
			if (!ctx.hasUI) {
				output(ctx, "/actions paste needs a dialog-capable mode.", "warning");
				return;
			}
			const opened = generation;
			const text = await ctx.ui.editor("Actions · Paste or type selected text", sanitize(parsed.prefill));
			if (text === undefined || opened !== generation) return;
			const selection = selectionFromText(text);
			if (!selection) {
				output(ctx, "No text selected.", "warning");
				return;
			}
			await chooseSelectionAction(pi, ctx, selection, deps, () => opened === generation);
			return;
		}
		const { action } = parsed;
		if (!parsed.text.trim()) {
			output(ctx, `Pass text to /actions ${action}, or use /actions paste.`, "warning");
			return;
		}
		const selection = selectionFromText(parsed.text);
		if (!selection) {
			output(ctx, "No text selected.", "warning");
			return;
		}
		const opened = generation;
		await applySelectionAction(pi, ctx, selection, action, deps, () => opened === generation);
	}

	const completions = [
		{ value: "quote", label: "quote", description: "Quote text into the existing draft" },
		{ value: "copy", label: "copy", description: "Copy explicit text to the clipboard" },
		{ value: "ask", label: "ask", description: "Prefill BTW with quoted text" },
		{ value: "paste", label: "paste", description: "Open an editor to paste or type text" },
	];
	pi.registerCommand("actions", {
		description: "Quote, copy or ask about selected text without sending (/actions [quote|copy|ask|paste] [text])",
		getArgumentCompletions(prefix) {
			const text = prefix.trimStart().toLowerCase();
			if (/\s/.test(text)) return null;
			const matches = completions.filter(item => item.value.startsWith(text));
			return matches.length ? matches : null;
		},
		handler: runCommand,
	});
	const editor = defineShortcuts("actions", "Editor", {
		actions: ["Alt+X", "Text actions", "Open /actions to quote, copy or ask about selected lines without sending."],
	}).register(pi)();
	pi.registerShortcut(editor.actions.key, {
		description: "Actions for selected text: quote into draft, copy or ask in BTW",
		handler: interactive,
	});
}

export default function actions(pi: ExtensionAPI) {
	createActions(pi);
}
