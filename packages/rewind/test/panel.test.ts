import assert from "node:assert/strict";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import type { TrackedChange } from "../src/checkpoints.ts";
import { createRewindPanel, type RewindAction } from "../src/panel.ts";

function change(overrides: Partial<TrackedChange> = {}): TrackedChange {
	const before = overrides.before;
	const after = overrides.after ?? "after\n";
	return {
		id: 1, turn: 1, tool: "edit", path: "src/a.ts", root: "/tmp/work",
		before: "before\n", after,
		beforeLines: before === undefined ? 0 : before.split("\n").length,
		afterLines: after.split("\n").length,
		bytes: Buffer.byteLength(before ?? "") + Buffer.byteLength(after),
		lastSeq: 1, identity: "fixture",
		...overrides,
	};
}

function panel(changes: readonly TrackedChange[], enabled = true, height = 24, width = 90, review?: string) {
	const actions: (RewindAction | undefined)[] = [];
	let redraws = 0;
	const component = createRewindPanel({
		changes, enabled, review, theme, keys: getKeybindings(),
		height: () => height,
		redraw: () => { redraws++; },
		done: action => actions.push(action),
	});
	return {
		component, actions, width,
		rows: (w = width) => component.render(w),
		draw: (w = width) => component.render(w).map(stripTerminalSequences).join("\n"),
		key: (data: string) => component.handleInput?.(data),
		redraws: () => redraws,
	};
}

test("list and preview show file, status and diff; restore and export actions return only ids", () => {
	const older = change({ id: 1, turn: 1, path: "src/a.ts", before: "one\n", after: "two\n" });
	const newer = change({ id: 2, turn: 2, tool: "write", path: "src/new.ts", before: undefined, after: "created\n" });
	const p = panel([newer, older]);
	for (const width of [90, 48, 30, 12]) assertFits(p.rows(width), width, 24);
	assert.match(p.draw(), /Rewind · on · 2 changes/);
	assert.match(p.draw(), /src\/new\.ts/);
	assert.match(p.draw(), /new file/);

	p.key("\r");
	assert.match(p.draw(), /#2 · src\/new\.ts/);
	assert.match(p.draw(), /Review only: this change created the file/);
	p.key("r");
	assert.match(p.draw(), /Review only: rewind never deletes created files/);
	assert.deepEqual(p.actions, []);
	p.key("e");
	assert.match(p.draw(), /No pre-edit copy exists for a created file/);
	assert.deepEqual(p.actions, []);

	p.key("\x1b");
	assert.match(p.draw(), /src\/new\.ts/);
	p.key("\x1b[B");
	p.key("\r");
	assert.match(p.draw(), /#1 · src\/a\.ts/);
	assert.match(p.draw(), /Restore requires the current file text/);
	assert.match(p.draw(), /-1 one/);
	assert.match(p.draw(), /\+1 two/);
	p.key("e");
	assert.deepEqual(p.actions, [{ type: "export", id: 1 }]);

	const p2 = panel([older]);
	p2.key("\r");
	p2.key("r");
	assert.deepEqual(p2.actions, [{ type: "restore", id: 1 }]);
});

test("read-only diff mode cannot export or restore a file", () => {
	const p = panel([change()], true, 24, 90, "Session edits");
	p.key("\r");
	p.key("r");
	p.key("e");
	assert.match(p.draw(), /Session edits/);
	assert.doesNotMatch(p.draw(), /r restore|e export/);
	assert.deepEqual(p.actions, []);
});

test("empty and off states explain how to start, and q or escape closes", () => {
	const p = panel([], false);
	assert.match(p.draw(), /Rewind · off · 0 changes/);
	assert.match(p.draw(), /Capture is off/);
	p.key("q");
	assert.deepEqual(p.actions, [undefined]);

	const p2 = panel([], true);
	assert.match(p2.draw(), /No tracked changes yet/);
	p2.key("\x1b");
	assert.deepEqual(p2.actions, [undefined]);
});

test("long or control-character diffs stay bounded, sanitized and scrollable", () => {
	const longLines = Array.from({ length: 650 }, (_, i) => `line ${i} \x1b[31mred\x1b[0m 中文`);
	const before = "start\n";
	const after = longLines.join("\n") + "\n";
	const p = panel([change({ id: 7, path: "src/\x1b[2Jevil.txt", before, after })], true, 18);
	p.key("\r");
	for (const width of [95, 60, 20]) {
		const rows = p.rows(width);
		assertFits(rows, width, 18);
		assert.ok(rows.every(line => !line.includes("\x1b[31m") && !line.includes("\x1b[2J")), "file ANSI is stripped");
	}
	const first = p.draw();
	assert.match(first, /line 0 red 中文/);
	assert.doesNotMatch(first, /line 650/);
	p.key("\x1b[6~");
	assert.notEqual(p.draw(), first);
	p.key("\x1b[F");
	assert.match(p.draw(), /diff truncated after 500 lines/);
	const scrolled = p.draw();
	const event = { type: "wheel", wheelDelta: -5 } as const;
	assert.deepEqual(p.component.handleMouse?.(event as any), { handled: true, render: true });
	assert.notEqual(p.draw(), scrolled);
	p.key("\x1b[H");
	assert.match(p.draw(), /line 0/);
});
