import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { showReport, table } from "../dist/ui.js";
import { assertFits, theme } from "../../../test-utils/tui.ts";

test("tables allocate the remaining columns to the flexible cell", () => {
	const t = table(25, ["fill", 3, 5], "  ");
	assert.equal(t.available, 13);
	const line = t.row("中文 🐈 and a rather long suffix", "1", "$12");
	assert.equal(visibleWidth(line), 25);
	assert.match(stripTerminalSequences(line), /… +1 +\$12$/);
	assert.throws(() => table(40, [4, 5]));
	assert.throws(() => table(40, ["fill", "fill"]));
});

function host(rows: number) {
	let panel!: Component;
	const tui = { terminal: { rows }, requestRender() {} };
	const ctx = {
		ui: {
			custom(factory: (...params: unknown[]) => Component) {
				return new Promise<void>(done => { panel = factory(tui, theme, getKeybindings(), done); });
			},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, tui, get panel() { return panel; } };
}

test("paging doesn't recompute a report, but actions, theme, content and width do", async () => {
	const ui = host(14);
	const { ctx, tui } = ui;
	let computations = 0;
	let version = 0;
	let count = 80;
	const report = showReport(ctx, {
		width: 90, title: () => "Report",
		revision: () => version,
		rows() {
			computations++;
			return Array.from({ length: count }, (_, n) => "Line " + n);
		},
		actions: [{ key: "c", label: "clear", run() { count = 1; } }],
	});
	const { panel } = ui;
	assert.match(panel.render(72)[1], /Line 0/);
	panel.handleInput!("\x1b[6~");
	assert.match(panel.render(72)[1], /Line 9/);
	for (let i = 0; i < 50; i++) {
		panel.handleInput!("j");
		assertFits(panel.render(72), 72, 12);
	}
	assert.equal(computations, 1);
	panel.invalidate();
	panel.render(72);
	version++;
	panel.render(72);
	panel.render(33);
	assert.equal(computations, 4);
	panel.handleInput!("c");
	assert.match(panel.render(33)[1], /Line 0/);
	assert.equal(computations, 5);
	tui.terminal.rows = 3;
	assertFits(panel.render(7), 7, 1);
	panel.handleInput!("\x1b");
	await report;
});

test("pinning never skips a record on page down or toggling details in a one-row viewport", async () => {
	const ui = host(9);
	let details = false;
	const report = showReport(ui.ctx, {
		width: 70, title: () => "Log",
		rows() {
			const rows = ["Column"], anchors: number[] = [];
			for (let i = 0; i < 13; i++) {
				anchors.push(rows.length);
				rows.push("Record " + i);
				if (details) rows.push("Details for " + i);
			}
			return { rows, anchors, headers: [{ index: 0, end: rows.length }] };
		},
		actions: [{ key: "d", label: "details", run() { details = !details; } }],
	});
	const { panel } = ui;
	const draw = () => panel.render(60).map(stripTerminalSequences);
	const seen = new Set<string>();
	for (let i = 0; i < 5; i++) {
		const rows = draw();
		assert.match(rows[1], /Column/);
		for (const match of rows.join("\n").matchAll(/Record (\d+)/g)) seen.add(match[1]);
		panel.handleInput!("\x1b[6~");
	}
	assert.deepEqual([...seen], Array.from({ length: 13 }, (_, i) => String(i)));
	ui.tui.terminal.rows = 3;
	panel.handleInput!("\x1b[H");
	draw();
	panel.handleInput!("j");
	panel.handleInput!("j");
	assert.match(draw()[0], /Record 1$/);
	panel.handleInput!("d");
	assert.match(draw()[0], /Record 1$/);
	panel.handleInput!("q");
	await report;
});
