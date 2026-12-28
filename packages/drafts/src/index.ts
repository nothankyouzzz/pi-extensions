import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { createBrowser, editorKeys, draftKeys, type DraftAction, type DraftBrowserComponent } from "./browser.ts";
import { DraftStash, draftError, draftErrorMessage } from "./stash.ts";

type AnyContext = ExtensionContext | ExtensionCommandContext;

function notify(ctx: AnyContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

function readEditor(ctx: AnyContext) {
	try {
		return ctx.ui.getEditorText();
	} catch {
		notify(ctx, "Could not read the editor draft.", "error");
		return;
	}
}

function writeEditor(ctx: AnyContext, text: string) {
	try {
		ctx.ui.setEditorText(text);
		return true;
	} catch {
		return false;
	}
}

function joinDraft(current: string, draft: string) {
	if (!current || !draft) return current + draft;
	return current.endsWith("\n") || draft.startsWith("\n") ? current + draft : `${current}\n${draft}`;
}

function switchDraft(ctx: AnyContext, stash: DraftStash, id: string) {
	if (!stash.get(id)) return notify(ctx, draftErrorMessage("missing"), "warning");
	const current = readEditor(ctx);
	if (current === undefined) return;
	const before = stash.snapshot();
	const result = stash.switchDraft(id, current);
	if (!result.ok) return notify(ctx, `Cannot switch: ${draftErrorMessage(result.error)}`, "warning");
	if (!writeEditor(ctx, result.text)) {
		stash.restore(before);
		return notify(ctx, "Could not switch drafts; editor unchanged.", "error");
	}
	notify(ctx, `Switched draft (${stash.size} stashed).`);
}

function insertDraft(ctx: AnyContext, stash: DraftStash, id: string) {
	const selected = stash.get(id);
	if (!selected) return notify(ctx, draftErrorMessage("missing"), "warning");
	if (draftError(selected.text)) return notify(ctx, "Cannot insert that draft.", "warning");
	const current = readEditor(ctx);
	if (current === undefined) return;
	if (!writeEditor(ctx, joinDraft(current, selected.text))) {
		return notify(ctx, "Could not insert the draft; editor unchanged.", "error");
	}
	notify(ctx, "Draft inserted into the editor.");
}

export default function drafts(pi: ExtensionAPI) {
	if (isWorker()) return;

	const stash = new DraftStash();
	let active: DraftBrowserComponent | undefined;
	let generation = 0;

	const reset = () => {
		generation++;
		const current = active;
		active = undefined;
		current?.close();
		stash.clear();
	};
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("session_tree", reset);

	function saveOrRestore(ctx: ExtensionContext) {
		const current = readEditor(ctx);
		if (current === undefined) return;
		if (!current.length) {
			const latest = stash.latest();
			if (!latest) return notify(ctx, "No stashed drafts on this branch.", "info");
			const error = draftError(latest.text);
			if (error) return notify(ctx, draftErrorMessage(error), "warning");
			if (!writeEditor(ctx, latest.text)) return notify(ctx, "Could not restore the draft; stash unchanged.", "error");
			stash.remove(latest.id);
			return notify(ctx, `Restored latest draft (${stash.size} stashed).`, "info");
		}
		const before = stash.snapshot();
		const added = stash.add(current);
		if (!added.ok) return notify(ctx, draftErrorMessage(added.error), "warning");
		if (!writeEditor(ctx, "")) {
			stash.restore(before);
			return notify(ctx, "Could not save the draft; editor unchanged.", "error");
		}
		notify(ctx, `Draft stashed (${stash.size} stashed).`, "info");
	}

	const editor = editorKeys.register(pi)();
	const bindings = draftKeys.register(pi);
	pi.registerShortcut(editor.stash.key, {
		description: "Stash editor draft or restore the latest draft",
		handler: saveOrRestore,
	});

	pi.registerCommand("drafts", {
		description: "Preview, switch, insert or remove stashed editor drafts on this branch",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				if (ctx.hasUI) notify(ctx, "Drafts list requires interactive mode.", "warning");
				return;
			}
			if (active) return notify(ctx, "Drafts list is already open.", "warning");
			if (!stash.size) return notify(ctx, "No stashed drafts on this branch.", "info");
			const openedGeneration = generation;
			let opened: DraftBrowserComponent | undefined;
			let result: DraftAction | undefined;
			try {
				result = await ctx.ui.custom<DraftAction | undefined>((tui, theme, keys, done) => {
					const component = createBrowser(stash, {
						editor, bindings: bindings(),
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
				}, { overlay: true, overlayOptions: () => ({ anchor: "center", width: 100, margin: 1 }) });
			} catch {
				return notify(ctx, "Draft list could not open.", "error");
			} finally {
				if (active === opened) active = undefined;
			}
			if (openedGeneration !== generation || !result) return;
			if (result.action === "switch") switchDraft(ctx, stash, result.id);
			else insertDraft(ctx, stash, result.id);
		},
	});
}

export { draftErrorMessage, DraftStash, MAX_DRAFT_CHARS, MAX_DRAFTS } from "./stash.ts";
