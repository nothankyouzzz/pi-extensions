import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { choices, defineShortcuts, offerSettings, onOff } from "@nothankyouzzz/pi-kit/extension";
import { clipboardImage, readAttachment, type Attachment } from "./attachments.ts";
import { createReview, type ImageReviewComponent, type StagedEntry } from "./review.ts";

// Pi appends resize hints as a final paragraph. Hide only that paragraph in the
// transcript; the session and model still need the original coordinate mapping.
const dimensionNote = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+\.\d{2} to map to original image\.\]$/;

function renderClipboardMessage(markdown: string) {
	if (!/\[image #\d+\]/.test(markdown)) return markdown;
	const start = markdown.lastIndexOf("\n\n[Image: original ");
	if (start < 0) return markdown;
	const hints = markdown.slice(start + 2).split("\n");
	return hints.every(line => dimensionNote.test(line)) ? markdown.slice(0, start) : markdown;
}

export default function clipboardImages(pi: ExtensionAPI) {
	const editor = defineShortcuts("clipboard-images", "Editor", {
		review: ["Alt+I", "Review images", "Preview or remove staged clipboard images without sending the draft."],
	}).register(pi)();
	const prefs = choices("clipboard-images", { inline: onOff });
	offerSettings(pi, { id: "clipboard-images", category: "ui", items: () => [
		prefs.item("inline", "Attachment previews", `Render inline images in the ${editor.review.label} review when supported. Does not change sending or removal.`),
	] });
	pi.registerMarkdownTransformer(renderClipboardMessage, { messageTypes: ["user"] });

	const files = new Map<string, Attachment>();
	let counter = 0;
	let active: ImageReviewComponent | undefined;
	let generation = 0;

	const reset = () => { generation++; active?.close(); active = undefined; files.clear(); };

	pi.on("session_start", (_, ctx) => {
		reset();
		if (ctx.mode !== "tui" || ctx.ui.getEditorComponent()) return;
		ctx.ui.setEditorComponent((tui, theme, keys) => {
			class ImageEditor extends CustomEditor {
				private pasteStarted = 0;
				private pendingPastes = 0;

				override handleInput(data: string) {
					if (keys.matches(data, "app.clipboard.pasteImage")) {
						const now = Date.now();
						if (!this.pendingPastes || now - this.pasteStarted > 10000) {
							this.pasteStarted = now;
							this.pendingPastes = 0;
						}
						this.pendingPastes++;
					}
					super.handleInput(data);
				}

				private nextMarker(present: string) {
					let marker: string;
					do { marker = `[image #${++counter}]`; } while (files.has(marker) || present.includes(marker));
					return marker;
				}

				override insertTextAtCursor(text: string) {
					if (!this.pendingPastes) return super.insertTextAtCursor(text);
					this.pendingPastes--;
					const attachment = clipboardImage(text, this.pasteStarted);
					if (!attachment || /^[!/]/.test(this.getText().trimStart())) {
						return super.insertTextAtCursor(text);
					}
					const marker = this.nextMarker(this.getText());
					files.set(marker, attachment);
					super.insertTextAtCursor(marker);
				}
			}
			return new ImageEditor(tui, theme, keys, { embedWorkingStatus: true });
		});
	});
	pi.on("session_shutdown", reset);
	pi.on("session_tree", reset);

	function staged(ctx: ExtensionContext): StagedEntry[] {
		const text = ctx.ui.getEditorText();
		for (const marker of [...files.keys()]) if (!text.includes(marker)) files.delete(marker);
		return [...files].filter(([marker]) => text.includes(marker)).map(([marker, attachment]) => ({ marker, attachment }));
	}

	function removeMarker(ctx: ExtensionContext, marker: string) {
		try {
			const text = ctx.ui.getEditorText();
			if (text.includes(marker)) ctx.ui.setEditorText(text.split(marker).join(""));
		} catch {
			return false;
		}
		files.delete(marker);
		return true;
	}

	pi.registerShortcut(editor.review.key, {
		description: "Review or remove staged clipboard images",
		async handler(ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI || active) return;
			let list: StagedEntry[];
			try {
				list = staged(ctx);
			} catch {
				return ctx.ui.notify("Could not read the editor draft.", "error");
			}
			if (!list.length) return ctx.ui.notify("No staged image attachments in the editor.", "info");
			const openedGeneration = generation;
			let opened: ImageReviewComponent | undefined;
			try {
				await ctx.ui.custom<void>((tui, theme, keys, done) => {
					const component = createReview({
						inline: prefs.get("inline") === "On",
						theme, keys,
						height: () => Math.max(1, tui.terminal.rows - 2),
						redraw: () => tui.requestRender(),
						entries: () => { try { return staged(ctx); } catch { return []; } },
						remove: marker => openedGeneration === generation && removeMarker(ctx, marker),
						close: () => {
							if (active === component) active = undefined;
							done();
						},
					});
					opened = component;
					active = component;
					return component;
				}, { overlay: true, overlayOptions: { anchor: "center", width: 72, margin: 1 } });
			} catch {
				if (ctx.hasUI) ctx.ui.notify("Image review could not open.", "error");
			} finally {
				if (active === opened) active = undefined;
			}
		},
	});

	pi.on("input", async (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive" || !files.size) return;
		const opened = generation;
		const draft = [...files.keys()];
		const markers = new Set(event.text.match(/\[image #\d+\]/g));
		const attachments = [...markers].map(marker => files.get(marker)).filter(file => file !== undefined);
		if (!attachments.length) {
			files.clear();
			return;
		}
		function cancel(reason: string) {
			if (opened !== generation) return { action: "handled" } as const;
			ctx.ui.notify(reason, "warning");
			if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
			return { action: "handled" } as const;
		}
		if (pi.getSettings().images?.blockImages) return cancel("Image input is disabled in settings.");
		if (!ctx.model?.input.includes("image")) return cancel("Select a model with image support or remove the attachment.");
		const images = [...(event.images ?? [])];
		try {
			for (const attachment of attachments) {
				const image = await readAttachment(attachment);
				if (opened !== generation) return { action: "handled" };
				if (!image) return cancel("Clipboard image changed or is unsupported. Paste it again.");
				images.push(image);
			}
		} catch {
			return cancel("Could not read the clipboard image. Paste it again.");
		}
		if (opened !== generation) return { action: "handled" };
		// A later input hook can cancel a handoff and restore the draft. Keep its
		// attachments available until Pi actually starts the user message.
		for (const marker of draft) if (!markers.has(marker)) files.delete(marker);
		// Pi normalizes attachments to the selected model's image limits before delivery.
		return { action: "transform", text: event.text, images };
	});

	pi.on("message_start", ({ message }) => {
		if (!files.size || message.role !== "user") return;
		const text = typeof message.content === "string" ? message.content
			: message.content.map(part => part.type === "text" ? part.text : "").join("\n");
		for (const marker of text.match(/\[image #\d+\]/g) ?? []) files.delete(marker);
	});
}
