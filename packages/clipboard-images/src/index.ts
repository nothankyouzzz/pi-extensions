import { lstatSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { CustomEditor, detectSupportedImageMimeTypeFromFile, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi writes the clipboard to a fresh temporary file before calling insertTextAtCursor.
// Never scan submitted text for file paths: mentioning a file isn't consent to upload it.
type Attachment = { path: string; stat: BigIntStats };

function clipboardImage(path: string, since: number): Attachment | undefined {
	if (dirname(path) !== tmpdir() || !/^pi-clipboard-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(png|jpg|webp|gif)$/.test(basename(path))) return;
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (stat?.isFile() && Math.ceil(Number(stat.ctimeNs) / 1e6) >= since) return { path, stat };
}

// A draft can outlive its temporary file. Only send the file the user pasted.
async function readAttachment({ path, stat }: Attachment) {
	const unchanged = (now: BigIntStats) => now.isFile() && now.dev === stat.dev &&
		now.ino === stat.ino && now.ctimeNs === stat.ctimeNs && now.size === stat.size;
	const file = await open(path, "r");
	try {
		if (!unchanged(await file.stat({ bigint: true }))) return;
		const mimeType = await detectSupportedImageMimeTypeFromFile(path);
		if (!mimeType) return;
		const data = await file.readFile("base64");
		if (unchanged(await file.stat({ bigint: true }))) return { type: "image" as const, mimeType, data };
	} finally {
		await file.close();
	}
}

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
	pi.registerMarkdownTransformer(renderClipboardMessage, { messageTypes: ["user"] });

	const files = new Map<string, Attachment>();
	let counter = 0;

	pi.on("session_start", (_, ctx) => {
		files.clear();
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

				override insertTextAtCursor(text: string) {
					if (!this.pendingPastes) return super.insertTextAtCursor(text);
					this.pendingPastes--;
					const attachment = clipboardImage(text, this.pasteStarted);
					if (!attachment || /^[!/]/.test(this.getText().trimStart())) {
						return super.insertTextAtCursor(text);
					}
					const marker = `[image #${++counter}]`;
					files.set(marker, attachment);
					super.insertTextAtCursor(marker);
				}
			}
			return new ImageEditor(tui, theme, keys, { embedWorkingStatus: true });
		});
	});

	pi.on("input", async (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive" || !files.size) return;
		const draft = [...files.keys()];
		const markers = new Set(event.text.match(/\[image #\d+\]/g));
		const attachments = [...markers].map(marker => files.get(marker)).filter(file => file !== undefined);
		if (!attachments.length) {
			files.clear();
			return;
		}
		function cancel(reason: string) {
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
				if (!image) return cancel("Clipboard image changed or is unsupported. Paste it again.");
				images.push(image);
			}
		} catch {
			return cancel("Could not read the clipboard image. Paste it again.");
		}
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
