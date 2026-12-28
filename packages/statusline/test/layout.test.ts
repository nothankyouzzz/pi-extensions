import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { draft } from "../src/editor.ts";
import { defaults, parseSettings, presets, sides } from "../src/layout.ts";
import { render } from "../src/render.ts";

const theme = { fg: (_: string, s: string) => "\x1b[2m" + s + "\x1b[0m" } as Theme;
const snapshot = {
	values: new Map(Object.entries({
		cwd: "~/project", git: "(main)", session: "Roadmap", provider: "(p)", model: "model",
		thinking: "high", speed: "fast", context: "24.4%/828k", cache: "CH 99.9%", usage: "7d 19%",
		ttft: "ttft 4.18s", tps: "42.8 t/s",
	})),
	notices: ["watch\nready", "ok"],
};

test("balanced reproduces the two rows, independent extension notices and native dim styling", () => {
	const rows = render(defaults(), snapshot, theme, 94);
	assert.equal(rows.length, 3);
	assert.equal(visibleWidth(rows[0]), 94);
	assert.equal(visibleWidth(rows[1]), 94);
	assert.match(rows[0], /^\x1b\[2m/);
	assert.match(stripTerminalSequences(rows[0]), /^~\/project \(main\) • Roadmap  +\(p\) model · high · fast$/);
	assert.match(stripTerminalSequences(rows[1]), /^24\.4%\/828k · CH 99\.9% · 7d 19%  +ttft 4\.18s · 42\.8 t\/s$/);
	assert.equal(stripTerminalSequences(rows[2]), "watch ready ok");
});

test("a context warning cannot brighten separators, neighbouring values or right-aligned metrics", () => {
	const colors = { dim: 90, warning: 33, error: 31 };
	// Pi's fg() resets the foreground at the end of each run, not to the
	// previous color. Looking only at the start of an ANSI line misses this bug.
	const terminal = { fg: (tone: keyof typeof colors, s: string) => "\x1b[" + colors[tone] + "m" + s + "\x1b[39m" } as Theme;
	const values = new Map(snapshot.values);
	values.set("context", "83.6%/828k");
	values.set("usage", "\x1b[1;31m$303.63\x1b[0m");
	values.set("ttft", "\x1b[33mttft 4.02s\x1b[39m");
	values.set("tps", "12.2 t/s");
	for (const contextTone of ["warning", "error", undefined] as const) {
		const rows = render(defaults(), { values, contextTone, notices: ["\x1b[31mNotice\x1b[39m"] }, terminal, 164);
		assert.match(stripTerminalSequences(rows[1]), /^83\.6%\/828k · CH 99\.9% · \$303\.63 +ttft 4\.02s · 12\.2 t\/s$/);
		for (const line of rows) {
			let color = "39";
			for (const token of line.split(/(\x1b\[[0-9;]*m)/)) {
				if (token.startsWith("\x1b[")) color = token.slice(2, -1);
				else if (token.trim()) {
					const expected = token === "83.6%/828k" && contextTone ? contextTone : "dim";
					assert.equal(color, String(colors[expected]), token);
				}
			}
		}
	}
});

test("missing publishers leave no ghost separators or empty rows; availability is live", () => {
	const settings = parseSettings({ separator: " | ", lines: [
		{ left: ["git-changes", "git", "future", "model"], right: [] },
		{ left: [], right: ["another"] },
	] });
	const data = { values: new Map(snapshot.values), notices: [] };
	const text = () => render(settings, data, theme, 40).map(stripTerminalSequences);
	assert.deepEqual(text(), ["(main) | model"]);
	data.values.set("git-changes", "+4 -2");
	data.values.set("future", "new");
	assert.deepEqual(text(), ["+4 -2 | (main) | new | model"]);
	data.values.clear();
	assert.deepEqual(text(), []);
});

test("narrow and wide terminals respect display columns, controls, CJK, ANSI, and emoji", () => {
	const data = { values: new Map(snapshot.values), notices: ["x\ty"] };
	data.values.set("cwd", "~/很长的/项目/一直很长/🐈🐈/终点");
	data.values.set("usage", "\x1b[31m5h 9%\x1b[0m");
	data.values.set("session", "foo\nbar\r\x1b[2J");
	for (const lines of Object.values(presets)) {
		for (let width = 0; width < 130; ++width) {
			for (const row of render({ lines, separator: " · " }, data, theme, width)) {
				assert.ok(visibleWidth(row) <= width, `${width} columns: ${row}`);
				assert.doesNotMatch(row, /[\n\r\t]|\x1b\[2J/);
			}
		}
	}
	const small = render(defaults(), data, theme, 28).map(stripTerminalSequences);
	assert.match(small[0], /终点 +model/);
	assert.match(small[1], /24\.4%\/828k/);
	assert.doesNotMatch(small[0], /Roadmap|\(p\)/);
});

test("settings accept absent component IDs but reject typos, duplicates and control sequences", () => {
	assert.deepEqual(parseSettings(undefined), defaults());
	const valid = { left: ["unknown-addon"], right: [] };
	for (const raw of [null, [], { lines: [] }, { lines: [valid, valid] }, { lines: [valid, {}, {}] },
		{ lines: [{ left: ["#oops"], right: [] }] }, { lines: [{ left: [] }] }, { enabled: 0 },
		{ separator: "\n" }, { separator: "\x1b[2J" }, { seperator: " " }]) {
		assert.throws(() => parseSettings(raw));
	}
});

test("editor drafts preserve the starting layout, hidden positions and absent IDs across edits", () => {
	const initial = defaults();
	initial.lines[0].left.push("not-installed");
	const editor = draft(initial, ["third-party"]);
	assert.ok(editor.ids.includes("third-party"));
	assert.equal(editor.preset(), "custom");
	editor.cyclePreset(1);
	assert.equal(editor.preset(), "balanced");
	editor.cyclePreset(-1);
	assert.deepEqual(editor.layout.lines, initial.lines);
	editor.change("git", "toggle");
	editor.change("git", "toggle");
	assert.deepEqual(editor.layout.lines, initial.lines);
	editor.change("model", "side");
	assert.equal(editor.layout.lines[1].left.at(-1), "model");
	editor.change("model", "order", -1);
	assert.equal(editor.layout.lines[1].left.at(-2), "model");
	editor.toggleLines();
	editor.change("ttft", "toggle");
	editor.toggleLines();
	assert.equal(sides(editor.layout).flat().filter(id => id === "ttft").length, 1);
	editor.cycleSeparator(-1);
	assert.notEqual(editor.layout.separator, initial.separator);
	assert.deepEqual(initial.lines[0].right, presets.balanced[0].right);
	assert.doesNotThrow(() => parseSettings(editor.layout));
});

test("named layouts validate strictly while legacy settings without layouts keep working", () => {
	const legacy = parseSettings({
		enabled: false,
		lines: [{ left: ["git", "model"], right: [] }],
		separator: " | ",
	});
	assert.equal(legacy.enabled, false);
	assert.deepEqual(legacy.layouts, {});
	assert.deepEqual(parseSettings(undefined), defaults());

	const layout = { lines: [{ left: ["git"], right: ["model"] }], separator: " / " };
	const saved = parseSettings({ enabled: false, layouts: { work: layout, home: layout } });
	assert.equal(saved.enabled, false);
	assert.deepEqual(saved.layouts, { work: layout, home: layout });
	saved.layouts.work.lines[0].left.push("session");
	assert.deepEqual(layout.lines[0].left, ["git"]);

	const invalid = [
		{ layouts: [] },
		{ layouts: null },
		{ layouts: "work" },
		{ layouts: { Bad: layout } },
		{ layouts: { "bad name": layout } },
		{ layouts: { [""]: layout } },
		{ layouts: { work: null } },
		{ layouts: { work: { lines: layout.lines } } },
		{ layouts: { work: { lines: [], separator: " · " } } },
		{ layouts: { work: { lines: layout.lines, separator: "\n" } } },
		{ layouts: { work: { lines: layout.lines, separator: " · ", extra: true } } },
		{ layouts: { work: { lines: [{ left: ["git", "git"], right: [] }], separator: " · " } } },
		{ layouts: { work: { lines: [{ left: ["#bad"], right: [] }], separator: " · " } } },
	];
	for (const raw of invalid) assert.throws(() => parseSettings(raw));
});
