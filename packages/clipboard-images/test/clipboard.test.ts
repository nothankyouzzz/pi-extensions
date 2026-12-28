import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CustomEditor, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import clipboardImages from "../src/index.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function fixture(t: TestContext) {
	// A real clipboard read is async. Separate the keypress from the file's
	// filesystem timestamp without sleeping or depending on clock granularity.
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 1000 });
	const path = join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
	t.after(() => rmSync(path, { force: true }));
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let editor: CustomEditor;
	let render!: (s: string) => string;
	const settings = { images: { blockImages: false } };
	clipboardImages({
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, handler); },
		getSettings: () => settings,
		registerMarkdownTransformer(fn: typeof render) { render = fn; },
		registerShortcut() {},
	} as unknown as ExtensionAPI);
	const ctx = {
		mode: "tui", model: { input: ["text", "image"] },
		ui: {
			getEditorComponent: () => undefined,
			setEditorComponent(factory: (...params: unknown[]) => CustomEditor) {
				editor = factory({ requestRender() {} }, {}, {
					matches: (data: string, action: string) => data === "paste" && action === "app.clipboard.pasteImage",
				});
			},
			getEditorText: () => editor.getText(), setEditorText: (s: string) => editor.setText(s),
			notify() {},
		},
	};
	const emit = (event: string, data = {}) => handlers.get(event)!(data, ctx);
	emit("session_start");
	return {
		path, settings, render,
		paste(prefix = "") {
			editor.setText(prefix);
			editor.onPasteImage = () => {
				writeFileSync(path, Buffer.from(png, "base64"), { mode: 0o600, flag: "wx" });
				editor.insertTextAtCursor(path);
			};
			editor.handleInput("paste");
			return editor.getText();
		},
		input: (text: string) => emit("input", { source: "interactive", text }),
		tree: () => { emit("session_tree", {}); },
		sent: (text: string) => emit("message_start", { message: { role: "user", content: text } }),
	};
}

test("paste is an attachment until the user message actually starts", async t => {
	const f = fixture(t);
	const text = f.paste();
	assert.equal(text, "[image #1]");
	const expected = { action: "transform", text, images: [{ type: "image", mimeType: "image/png", data: png }] };
	assert.deepEqual(await f.input(text), expected);
	assert.deepEqual(await f.input(text), expected);
	f.sent(text);
	assert.equal(await f.input(text), undefined);
});

test("paths and deleted placeholders never attach an image", async t => {
	const f = fixture(t);
	const text = f.paste();
	assert.equal(await f.input(f.path), undefined);
	assert.equal(await f.input(text), undefined);
});

test("a replacement image is not the attachment that was pasted", async t => {
	const f = fixture(t);
	const text = f.paste();
	writeFileSync(f.path, Buffer.concat([Buffer.from(png, "base64"), Buffer.from("changed")]));
	assert.deepEqual(await f.input(text), { action: "handled" });
});

test("disabled images cancel the send instead of silently sending text", async t => {
	const f = fixture(t);
	f.settings.images.blockImages = true;
	assert.deepEqual(await f.input(f.paste()), { action: "handled" });
});

test("a branch change during a pending handoff discards the stale attachment", async t => {
	const f = fixture(t);
	const text = f.paste();
	const pending = f.input(text);
	f.tree();
	assert.deepEqual(await pending, { action: "handled" });
	assert.equal(await f.input(text), undefined);
});

test("slash commands keep paths and only generated image hints are hidden", t => {
	const f = fixture(t);
	assert.ok(f.paste("/test ").includes(f.path));
	const hint = "\n\n[Image: original 200x200, displayed at 100x100. Multiply coordinates by 2.00 to map to original image.]";
	assert.equal(f.render("example" + hint), "example" + hint);
	assert.equal(f.render("[image #1]" + hint), "[image #1]");
});
