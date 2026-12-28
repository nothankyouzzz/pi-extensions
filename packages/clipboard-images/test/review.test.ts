import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CustomEditor, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager, TUI_KEYBINDINGS, getCapabilities, setCapabilities, stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import type { ImageReviewComponent } from "../src/review.ts";
import clipboardImages from "../src/index.ts";

type InputResult = { action: "transform"; text: string; images: unknown[] } | { action: "handled" } | undefined;

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function fixture(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 1000 });
	const paths: string[] = [];
	t.after(() => { for (const path of paths) rmSync(path, { force: true }); });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> | void }>();
	const notices: { message: string; level: string }[] = [];
	const settings = { images: { blockImages: false } };
	let editor!: CustomEditor;
	let render!: (s: string) => string;
	let component: ImageReviewComponent | undefined;
	let redraws = 0;
	const tui = { terminal: { rows: 22 }, requestRender() { redraws++; } };
	clipboardImages({
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, handler); },
		getSettings: () => settings,
		registerMarkdownTransformer(fn: typeof render) { render = fn; },
		registerShortcut(key: string, options: { handler: (ctx: unknown) => Promise<void> | void }) { shortcuts.set(key, options); },
	} as unknown as ExtensionAPI);
	const ctx = {
		mode: "tui", hasUI: true, model: { input: ["text", "image"] },
		ui: {
			getEditorComponent: () => undefined,
			setEditorComponent(factory: (...params: unknown[]) => CustomEditor) {
				editor = factory(tui, theme, {
					matches: (data: string, action: string) => data === "paste" && action === "app.clipboard.pasteImage",
				});
			},
			getEditorText: () => editor.getText(),
			setEditorText: (s: string) => editor.setText(s),
			notify(message: string, level = "info") { notices.push({ message, level }); },
			custom(factory: (...params: unknown[]) => ImageReviewComponent) {
				return new Promise<void>(resolve => {
					component = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), resolve);
				});
			},
		},
	};
	const emit = (event: string, data = {}) => handlers.get(event)!(data, ctx);
	emit("session_start");
	function pasteNew() {
		const path = join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
		paths.push(path);
		editor.onPasteImage = () => {
			writeFileSync(path, Buffer.from(png, "base64"), { mode: 0o600, flag: "wx" });
			editor.insertTextAtCursor(path);
		};
		editor.handleInput("paste");
	}
	return {
		paths, settings, notices, shortcuts, render,
		setText: (s: string) => editor.setText(s),
		getText: () => editor.getText(),
		pasteNew,
		input: (text: string) => emit("input", { source: "interactive", text }) as Promise<InputResult>,
		sent: (text: string) => emit("message_start", { message: { role: "user", content: text } }),
		emit,
		setRows(rows: number) { tui.terminal.rows = rows; },
		get component() { return component; },
		openReview() { return Promise.resolve(shortcuts.get("alt+i")!.handler(ctx)); },
		tick: () => new Promise(resolve => setImmediate(resolve)),
		async settle() {
			for (let i = 0; i < 500; i++) {
				const text = component!.render(70).map(stripTerminalSequences).join("\n");
				if (!text.includes("Checking attachment...")) return;
				await new Promise(resolve => setImmediate(resolve));
			}
			throw new Error("preview did not settle");
		},
	};
}

test("Alt+I opens a text-fallback review and removes one attachment without altering prose", async t => {
	const previous = getCapabilities();
	t.after(() => setCapabilities(previous));
	setCapabilities({ images: null, trueColor: false, hyperlinks: false });
	const f = fixture(t);
	assert.equal(f.shortcuts.has("alt+i"), true);
	assert.equal(f.shortcuts.has("alt+s"), false);
	assert.equal(f.shortcuts.has("alt+v"), false);
	assert.equal(Object.values(TUI_KEYBINDINGS).some(def => {
		const keys: string[] = Array.isArray(def.defaultKeys) ? [...def.defaultKeys] : [def.defaultKeys];
		return keys.includes("alt+i");
	}), false);

	f.pasteNew();
	f.pasteNew();
	assert.equal(f.getText(), "[image #1][image #2]");
	f.setText("keep before [image #1] middle [image #2] after");
	const done = f.openReview();
	const review = f.component!;
	await f.settle();
	for (const rows of [3, 4, 6, 9, 22]) {
		f.setRows(rows);
		for (const width of [1, 8, 24, 60]) assertFits(review.render(width), width, Math.max(1, rows - 2));
	}
	f.setRows(22);
	const plain = () => review.render(70).map(stripTerminalSequences).join("\n");
	assert.match(plain(), /Staged images · 2/);
	assert.match(plain(), /\[image #1\]/);
	assert.match(plain(), /Ready · image\/png · no inline preview/);
	const fallback = plain();
	for (const path of f.paths) assert.equal(fallback.includes(path), false);
	assert.equal(fallback.includes(png), false);

	review.handleInput!("\x1b[B");
	await f.settle();
	assert.match(plain(), /Selected \[image #2\]/);
	review.handleInput!("\x1b[A");
	await f.settle();
	review.handleInput!("\x1b[3~");
	await f.settle();
	assert.equal(f.getText(), "keep before  middle [image #2] after");
	assert.match(plain(), /Staged images · 1/);
	assert.match(plain(), /Removed \[image #1\]\./);
	assert.doesNotMatch(plain(), /› \[image #1\]/);
	review.handleInput!("\x1b");
	await done;

	const text = f.getText();
	const result = await f.input(text);
	assert.ok(result?.action === "transform");
	assert.equal(result.text, text);
	assert.deepEqual(result.images, [{ type: "image", mimeType: "image/png", data: png }]);
	f.sent(text);
	assert.equal(await f.input(text), undefined);
});

test("inline preview requires terminal support and re-checks file identity before rendering", async t => {
	const previous = getCapabilities();
	t.after(() => setCapabilities(previous));
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	const f = fixture(t);
	f.pasteNew();
	const done = f.openReview();
	const review = f.component!;
	await f.settle();
	const first = review.render(90);
	assert.ok(first.some(line => line.includes("\x1b_G")), "expected an inline image sequence");
	assert.equal(first.join("\n").includes(f.paths[0]!), false);
	writeFileSync(f.paths[0]!, Buffer.concat([Buffer.from(png, "base64"), Buffer.from("changed")]));
	const later = review.render(90);
	assert.equal(later.some(line => line.includes("\x1b_G")), false);
	const text = later.map(stripTerminalSequences).join("\n");
	assert.match(text, /File changed or removed\. Paste it again\./);
	assert.doesNotMatch(text, /Ready/);
	review.handleInput!("\x1b");
	await done;
	assert.deepEqual(await f.input("[image #1]"), { action: "handled" });
});

test("tree navigation, cancellation and successful sends never leave stale attachments", async t => {
	const f = fixture(t);
	f.pasteNew();
	assert.equal(f.getText(), "[image #1]");
	f.settings.images.blockImages = true;
	assert.deepEqual(await f.input(f.getText()), { action: "handled" });
	assert.equal(f.getText(), "[image #1]");
	f.settings.images.blockImages = false;

	f.emit("session_tree", {});
	assert.equal(f.getText(), "[image #1]");
	assert.equal(await f.input(f.getText()), undefined);

	f.pasteNew();
	assert.equal(f.getText(), "[image #1][image #2]");
	const result = await f.input(f.getText());
	assert.ok(result?.action === "transform");
	assert.equal(result.images.length, 1);
	assert.equal(result.text, "[image #1][image #2]");
	f.sent(result.text);
	assert.equal(await f.input(result.text), undefined);
});

test("a restored placeholder is not reused for a new paste after reload", async t => {
	const f = fixture(t);
	f.setText("[image #1] restored draft");
	f.pasteNew();
	const text = f.getText();
	assert.match(text, /\[image #2\]/);
	assert.equal(text.split("[image #2]").length, 2);
	const result = await f.input(text);
	assert.ok(result?.action === "transform");
	assert.equal(result.images.length, 1);
	assert.equal(result.text, text);
});
