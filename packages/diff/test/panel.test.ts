import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { buildDraftQuestion } from "../src/format.ts";
import { scanChanges, type ChangeSnapshotOk } from "../src/git.ts";
import { createDiffPanel, type DiffPanelControls, type DraftRequest } from "../src/panel.ts";

function testEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || key === "GIT_INDEX_FILE" || key === "GIT_EXTERNAL_DIFF" || key.startsWith("GIT_CONFIG_")) {
			delete env[key];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_SYSTEM = "/dev/null";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_PAGER = "cat";
	env.PAGER = "cat";
	return env;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: testEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(cwd: string, path: string, content: string) {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), content);
}

async function fixture(t: TestContext): Promise<ChangeSnapshotOk> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-panel-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	write(cwd, "clean.txt", "clean\n");
	for (let i = 0; i < 12; i++) write(cwd, `file-${String(i).padStart(2, "0")}.txt`, "old\n");
	const weird = "中文/秘密\tname.txt";
	write(cwd, weird, "旧\n");
	git(cwd, "add", "-A", "--");
	git(cwd, "commit", "-q", "-m", "base");
	for (let i = 0; i < 12; i++) write(cwd, `file-${String(i).padStart(2, "0")}.txt`, "new\n");
	write(cwd, weird, "旧\n新\x1b[31m红\x1b[0m\n" + "很长的中文行".repeat(60) + "\n");
	write(cwd, "untracked.txt", "fresh\x1b[2Jsecret\n");
	const result = await scanChanges(cwd);
	assert.equal(result.ok, true);
	return result as ChangeSnapshotOk;
}

const click: TuiMouseEvent = {
	type: "click", button: "left", x: 10, y: 2, screenX: 12, screenY: 4, width: 90, height: 15,
	shift: false, ctrl: false, alt: false,
};

function controls(height: { value: number }, overrides: Partial<DiffPanelControls> = {}) {
	let redraws = 0;
	const closes: Array<DraftRequest | undefined> = [];
	const host: DiffPanelControls = {
		theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		height: () => height.value,
		redraw: () => { redraws++; },
		close: result => { closes.push(result); },
		...overrides,
	};
	return { host, closes, get redraws() { return redraws; } };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

test("renders within bounds at every size, including narrow CJK and terminal controls", async t => {
	const snapshot = await fixture(t);
	const height = { value: 22 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	const list = ui.render(90);
	assert.match(list.map(stripTerminalSequences).join("\n"), /file-00\.txt/);
	for (const [width, rows] of [[90, 22], [60, 18], [40, 15], [25, 8], [16, 7], [8, 3], [3, 1], [1, 1], [70, 12]]) {
		height.value = rows;
		ui.invalidate();
		const lines = ui.render(width);
		assertFits(lines, width, rows);
		assert.doesNotMatch(lines.join("\n"), /\x1b\[31m|\x1b\[2J|\x1b\]/, "file content escapes must not reach the TUI");
	}
	// Open the last (CJK) file and check the patch view at narrow sizes too.
	height.value = 15;
	ui.handleInput!("\x1b[F"); // End selects the last file
	ui.handleInput!("\r");
	await waitFor(() => ui.render(90).map(stripTerminalSequences).join("\n").includes("+新"), "weird patch load");
	const patch = ui.render(90).map(stripTerminalSequences).join("\n");
	assert.match(patch, /秘密/);
	assert.match(patch, /\+新/);
	assert.match(patch, /红/);
	assert.doesNotMatch(patch, /\x1b\[31m|\x1b\[2J/);
	for (const [width, rows] of [[60, 16], [24, 8], [12, 5], [5, 2], [2, 1]]) {
		height.value = rows;
		const lines = ui.render(width);
		assertFits(lines, width, rows);
		assert.doesNotMatch(lines.join("\n"), /\x1b\[31m|\x1b\[2J|\x1b\]/);
	}
	ui.dispose();
});

test("mouse wheel scrolls, clicking a file opens its patch and Esc returns to the list", async t => {
	const snapshot = await fixture(t);
	const height = { value: 12 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	const first = ui.render(90).map(stripTerminalSequences).join("\n");
	assert.match(first, /file-00\.txt/);
	const wheel = ui.handleMouse!({ ...click, type: "wheel", wheelDelta: 4 });
	assert.deepEqual(wheel, { handled: true });
	const scrolled = ui.render(90).map(stripTerminalSequences).join("\n");
	assert.doesNotMatch(scrolled, /file-00\.txt/);
	assert.match(scrolled, /file-04\.txt/);
	// Click the first visible file row (row 2: border, header, first content row).
	const clicked = ui.handleMouse!({ ...click, type: "click", y: 2 });
	assert.deepEqual(clicked, { handled: true });
	await waitFor(() => ui.render(90).map(stripTerminalSequences).join("\n").includes("+new"), "clicked patch");
	const patch = ui.render(90).map(stripTerminalSequences).join("\n");
	assert.match(patch, /Diff · Working tree vs HEAD · file-04\.txt/);
	assert.match(patch, /\+new/);
	assert.equal(host.closes.length, 0);
	// Header clicks do nothing.
	assert.equal(ui.handleMouse!({ ...click, type: "click", y: 1 }), undefined);
	ui.handleInput!("\x1b");
	assert.match(ui.render(90).map(stripTerminalSequences).join("\n"), /Diff · Working tree vs HEAD/);
	ui.handleInput!("q");
	assert.equal(host.closes.length, 1);
	assert.equal(host.closes[0], undefined);
	ui.dispose();
});

test("keyboard paging, home/end and mode tabs work; unavailable branch explains itself", async t => {
	const snapshot = await fixture(t);
	const height = { value: 12 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	const draw = () => ui.render(90).map(stripTerminalSequences).join("\n");
	assert.match(draw(), /› \[M\]  file-00\.txt/);
	ui.handleInput!("\x1b[6~"); // page down
	assert.match(draw(), /› \[M\]  file-0[6-9]\.txt/);
	ui.handleInput!("\x1b[F"); // end
	assert.match(draw(), /› .*秘密/);
	ui.handleInput!("\x1b[H"); // home
	assert.match(draw(), /› \[M\]  file-00\.txt/);
	ui.handleInput!("\t");
	assert.match(draw(), /Diff · Staged vs HEAD/);
	assert.match(draw(), /No changes\./);
	ui.handleInput!("3");
	assert.match(draw(), /Diff · Branch/);
	// Main is the current branch, so no base candidate exists outside it.
	assert.match(draw(), /No base branch found/);
	ui.handleInput!("\r");
	ui.handleInput!("?");
	assert.equal(host.closes.length, 0);
	ui.handleInput!("1");
	assert.match(draw(), /Diff · Working tree vs HEAD/);
	ui.dispose();
});

test("question drafts are concise, preserve diff indentation and strip controls", () => {
	const question = buildDraftQuestion(
		{ label: "Working tree vs HEAD" },
		{ path: "src/\x1b[31m秘密\x1b[0m\nfile.ts" },
		{ text: "+const x = 1;\n \t+weird\x1b[2J\n\x1b[31m-removed\x1b[0m\n".repeat(200), truncated: false },
	);
	assert.match(question, /src\/秘密 file\.ts/);
	assert.doesNotMatch(question, /\x1b/);
	assert.ok(question.length <= 4300, `question was ${question.length} chars`);
	assert.match(question, /… diff truncated …/);
});

async function hunkFixture(t: TestContext): Promise<ChangeSnapshotOk> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-hunks-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	const lines = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`);
	const other = Array.from({ length: 10 }, (_, i) => `other line ${i}`);
	write(cwd, "src/feature.ts", lines.join("\n") + "\n");
	write(cwd, "src/other.ts", other.join("\n") + "\n");
	git(cwd, "add", "-A", "--");
	git(cwd, "commit", "-q", "-m", "base");
	const changed = [...lines];
	changed[3] = "const v3 = 300;";
	changed[20] = "const v20 = 200;";
	changed[37] = "const v37 = 370;";
	write(cwd, "src/feature.ts", changed.join("\n") + "\n");
	const otherChanged = [...other];
	otherChanged[4] = "other line changed";
	write(cwd, "src/other.ts", otherChanged.join("\n") + "\n");
	const result = await scanChanges(cwd);
	assert.equal(result.ok, true);
	return result as ChangeSnapshotOk;
}

test("hunk navigation and opt-in metadata split stay legible wide and narrow", async t => {
	const snapshot = await hunkFixture(t);
	const height = { value: 20 };
	const host = controls(height, { canSelect: true });
	const ui = createDiffPanel(snapshot, "working", host.host);
	const drawWide = () => ui.render(96).map(stripTerminalSequences).join("\n");
	assert.match(drawWide(), /src\/feature\.ts/);
	ui.handleInput!("\r");
	await waitFor(() => drawWide().includes("const v3 = 300"), "feature patch load");
	let wide = drawWide();
	assert.match(wide, /Diff · Working tree vs HEAD · src\/feature\.ts/);
	assert.doesNotMatch(wide, /status: M/);
	ui.handleInput!("]");
	wide = drawWide();
	assert.match(wide, /H1\/3 L\d+/);
	assert.match(wide, /Diff · Working tree vs HEAD · src\/feature\.ts · L\d+/);
	ui.handleInput!("i");
	wide = drawWide();
	assert.match(wide, /status: M · modified · \+3 -3/);
	assert.match(wide, /Hunks 3/);
	assert.ok(wide.split("\n").some(line => line.includes("status:") && line.includes("@@")),
		"wide opt-in metadata should sit beside the patch");
	assertFits(ui.render(96), 96, height.value);
	ui.handleInput!("]");
	const second = drawWide();
	assert.match(second, /H2\/3 L\d+/);
	assert.match(second, /const v20 = 200/);
	assert.doesNotMatch(second, /const v3 = 300/);
	ui.handleInput!("[");
	assert.match(drawWide(), /H1\/3 L\d+/);
	ui.handleInput!("[");
	assert.match(drawWide(), /First hunk\./);
	const resized = ui.render(40).map(stripTerminalSequences).join("\n");
	assert.match(resized, /status: M · modified · \+3 -3/);
	assert.ok(!resized.split("\n").some(line => line.includes("status:") && line.includes("@@")),
		"resizing a wide split to narrow should stack metadata above the patch");
	assertFits(ui.render(40), 40, height.value);
	ui.handleInput!("s");
	const selection = host.closes[0];
	assert.equal(selection?.type, "select");
	assert.match(selection?.text ?? "", /@@ .* \+/);
	assert.match(selection?.text ?? "", /\+const v20 = 200/);
	assert.doesNotMatch(selection?.text ?? "", /status: M/);
	ui.dispose();

	const narrowHost = controls(height);
	const narrowUi = createDiffPanel(snapshot, "working", narrowHost.host);
	narrowUi.render(40);
	narrowUi.handleInput!("\r");
	await waitFor(() => narrowUi.render(40).map(stripTerminalSequences).join("\n").includes("const v3 = 300"), "narrow patch load");
	narrowUi.handleInput!("i");
	const narrow = narrowUi.render(40).map(stripTerminalSequences).join("\n");
	assert.match(narrow, /status: M · modified · \+3 -3/);
	assert.match(narrow, /const v3 = 300/);
	assert.ok(!narrow.split("\n").some(line => line.includes("status:") && line.includes("diff --git")),
		"narrow metadata should stack above the patch instead of splitting");
	for (const [width, rows] of [[40, 20], [40, 15], [24, 8], [12, 5], [5, 2]]) {
		height.value = rows;
		assertFits(narrowUi.render(width), width, rows);
	}
	height.value = 20;
	narrowUi.handleInput!("i");
	assert.doesNotMatch(narrowUi.render(40).map(stripTerminalSequences).join("\n"), /status: M/);
	narrowUi.dispose();
});

test("hunk navigation reaches the last hunk when a short patch fits one screen", async t => {
	const snapshot = await hunkFixture(t);
	const height = { value: 40 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	const draw = () => ui.render(96).map(stripTerminalSequences).join("\n");
	ui.render(96);
	ui.handleInput!("\r");
	await waitFor(() => draw().includes("const v37 = 370"), "short patch load");
	const full = draw();
	assert.match(full, /const v3 = 300/);
	assert.match(full, /const v20 = 200/);
	assert.match(full, /const v37 = 370/);
	assert.doesNotMatch(full, /H\d\/3/);
	ui.handleInput!("]");
	assert.match(draw(), /H1\/3 L\d+/);
	ui.handleInput!("]");
	assert.match(draw(), /H2\/3 L\d+/);
	ui.handleInput!("]");
	assert.match(draw(), /H3\/3 L\d+/);
	ui.handleInput!("i");
	height.value = 16;
	const narrow = ui.render(58).map(stripTerminalSequences).join("\n");
	assert.match(narrow, /const v37 = 370/, "an explicit hunk must stay in view when the split collapses");
	assert.doesNotMatch(narrow, /const v3 = 300/);
	height.value = 40;
	ui.handleInput!("i");
	ui.handleInput!("]");
	assert.match(draw(), /Last hunk\./);
	ui.handleInput!("[");
	assert.match(draw(), /H2\/3 L\d+/);
	ui.dispose();
});

test("switching files clears the previous hunk selection", async t => {
	const snapshot = await hunkFixture(t);
	const height = { value: 20 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	const draw = () => ui.render(96).map(stripTerminalSequences).join("\n");
	ui.render(96);
	ui.handleInput!("\r");
	await waitFor(() => draw().includes("const v3 = 300"), "feature patch load");
	ui.handleInput!("]");
	ui.handleInput!("]");
	ui.handleInput!("]");
	assert.match(draw(), /H3\/3 L\d+/);
	ui.handleInput!("\x1b");
	ui.handleInput!("j");
	ui.handleInput!("\r");
	await waitFor(() => draw().includes("other line changed"), "other patch load");
	const other = draw();
	assert.match(other, /Diff · Working tree vs HEAD · src\/other\.ts/);
	assert.doesNotMatch(other, /H3\/3|L35–40/);
	ui.handleInput!("]");
	assert.match(draw(), /H1\/1 L\d+/);
	ui.dispose();
});

test("large patches style only visible rows per render", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-large-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	write(cwd, "big.txt", Array.from({ length: 1200 }, (_, i) => `row ${i}`).join("\n") + "\n");
	const scanned = await scanChanges(cwd);
	assert.equal(scanned.ok, true);
	const snapshot = scanned as ChangeSnapshotOk;
	let fgCalls = 0;
	const countingTheme = {
		...theme,
		fg(color: Parameters<typeof theme.fg>[0], text: string) {
			fgCalls++;
			return theme.fg(color, text);
		},
	} as unknown as DiffPanelControls["theme"];
	const height = { value: 12 };
	const host = controls(height, { theme: countingTheme });
	const ui = createDiffPanel(snapshot, "working", host.host);
	const draw = () => ui.render(90).map(stripTerminalSequences).join("\n");
	ui.render(90);
	ui.handleInput!("\r");
	await waitFor(() => draw().includes("+row 0"), "large patch load");
	fgCalls = 0;
	const first = ui.render(90);
	const firstCalls = fgCalls;
	assert.ok(firstCalls <= 60, `expected visible-row styling, got ${firstCalls} theme.fg calls`);
	assertFits(first, 90, height.value);
	assert.match(first.map(stripTerminalSequences).join("\n"), /\+row 0/);
	ui.handleInput!("\x1b[6~");
	fgCalls = 0;
	const scrolled = ui.render(90);
	const scrolledCalls = fgCalls;
	assert.ok(scrolledCalls <= 60, `expected visible-row styling after scroll, got ${scrolledCalls} theme.fg calls`);
	assertFits(scrolled, 90, height.value);
	assert.doesNotMatch(scrolled.map(stripTerminalSequences).join("\n"), /\+row 0/);
	ui.dispose();
});

test("dispose cancels pending loads and ignores later input", async t => {
	const snapshot = await fixture(t);
	const height = { value: 15 };
	const host = controls(height);
	const ui = createDiffPanel(snapshot, "working", host.host);
	ui.render(90);
	ui.handleInput!("\r");
	ui.dispose();
	await new Promise(resolve => setTimeout(resolve, 30));
	assert.equal(host.closes.length, 0);
	ui.handleInput!("?");
	ui.handleInput!("\r");
	ui.handleMouse!({ ...click, type: "wheel", wheelDelta: 2 });
	assert.equal(host.closes.length, 0);
	assert.deepEqual(ui.render(90), []);
});
