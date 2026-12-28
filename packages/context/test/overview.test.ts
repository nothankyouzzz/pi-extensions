import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { inspect, type Snapshot } from "../src/inspect.ts";
import { createPanel } from "../src/panel.ts";
import { pages } from "../src/report.ts";
import { fixture } from "./fixture.ts";

function snapshot(t: TestContext, used: number | null = 504_170): Snapshot {
	const { pi, ctx } = fixture(t);
	const base = inspect(pi, ctx);
	const limit = 828_400;
	const estimate = 417_498;
	return {
		...base, estimate, system: 2_159, definitions: 4_925,
		tools: Array.from({ length: 22 }, (_, i) => ({ label: "tool-" + i, tokens: i === 0 ? 305 : 220 })),
		messages: { ...base.messages, total: { count: 638, tokens: 410_414 } },
		usage: { limit, used, free: used === null ? null : limit - used, reserve: 43_600, enabled: true, threshold: 784_800 },
		gap: used === null ? null : used - estimate,
	};
}

function screen(data: Snapshot, height = 46) {
	return createPanel(data, "Overview", {
		theme, keys: getKeybindings(), height: () => height,
		redraw() {}, close() {}, async copy() {},
	});
}

const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");

test("wide overview separates occupied, available and reserved capacity without a padded tail", t => {
	const ui = screen(snapshot(t));
	const rows = ui.render(90);
	const text = plain(rows);
	assertFits(rows, 90, 21);
	assert.match(text, /60\.9% used +504,170 \/ 828,400 tokens +324,230 free/);
	assert.match(text, /Messages \(638\) +410,414 +49\.5%/);
	assert.match(text, /Tool definitions \(22\) +4,925 +0\.6%/);
	assert.match(text, /System prompt +2,159 +0\.3%/);
	assert.match(text, /Subtotal +417,498 +50\.4%/);
	assert.match(text, /Unattributed +86,672 +10\.5%/);
	assert.match(text, /Until auto-compact +280,630 +33\.9%/);
	assert.match(text, /Reserve +43,600 +5\.3%/);
	assert.match(text, /1 cell ≈ 4,142 tokens +Auto-compact at 784,800 \(94\.7%\)/);
	const map = rows.filter(row => row.startsWith("│  ") && /^[■□·▧] /.test(row.slice(3)))
		.map(row => row.slice(3, 42).replaceAll(" ", "")).join("");
	assert.equal(map, "■".repeat(101) + "□".repeat(21) + "·".repeat(67) + "▧".repeat(11));
	assert.doesNotMatch(text, /│ +│\n│ +│|scroll/);
	ui.handleInput!("2");
	assert.ok(ui.render(90).length < rows.length, "short reports shrink rather than insert empty lines");
});

test("unknown and overestimated usage never invent category sizes on the map", t => {
	const data = snapshot(t, null);
	const unknown = plain(screen(data).render(90));
	assert.match(unknown, /Usage unknown/);
	assert.match(unknown, /Remaining +unknown/);
	assert.doesNotMatch(unknown, /1 cell|% used|[■▧]/);
	const over = plain(screen(snapshot(t, 170_000)).render(90));
	assert.match(over, /Overestimate +247,498/);
	assert.match(over, /■ Used +170,000/);
	assert.doesNotMatch(over, /■ Messages|□ Unattributed/);
	assert.match(over, /Messages \(638\) +410,414/);
});

test("compact mode, disabled compaction and overflow preserve the distinction between limits", t => {
	const s = snapshot(t);
	const ui = screen(s);
	const compact = plain(ui.render(45));
	assert.doesNotMatch(compact, /1 cell/);
	assert.match(compact, /60\.9% used/);
	assert.match(compact, /280,630/);
	assert.match(plain(ui.render(90)), /1 cell/);
	s.usage = { ...s.usage, enabled: false, threshold: null, reserve: 43_600 };
	const off = plain(screen(s).render(90));
	assert.match(off, /Auto-compact: off/);
	assert.doesNotMatch(off, /▧|Reserve|Until auto-compact/);
	const past = plain(screen(snapshot(t, 799_900)).render(90));
	assert.match(past, /28,500 free/);
	assert.match(past, /Over threshold +15,100/);
	assert.doesNotMatch(past, /▧|Until auto-compact/);
	const overflow = plain(screen(snapshot(t, 840_000)).render(90));
	assert.match(overflow, /101\.4% used.+11,600 over window/);
	assert.doesNotMatch(overflow, /11,600 free|▧/);
});

test("relative bars distinguish small contributors without inflating the numeric share", t => {
	const ui = screen(snapshot(t));
	ui.handleInput!("3");
	const text = plain(ui.render(90));
	assert.match(text, /Relative size +Tokens +Share/);
	assert.match(text, /tool-0 +━{21} +305 +6\.2%/);
	assert.match(text, /tool-1 +━{15}·{6} +220 +4\.5%/);
});

test("navigate and resize at every column across the layout breakpoints", t => {
	const s = snapshot(t);
	s.modelLabel = "provider/" + "很长的模型名".repeat(18);
	for (const h of [1, 5, 6, 14, 17, 18, 19, 20, 21, 46]) {
		const ui = screen(s, h);
		for (const _page of pages) {
			for (let w = 1; w <= 96; w++) assertFits(ui.render(w), w, h);
			ui.handleInput!("\t");
		}
	}
});
