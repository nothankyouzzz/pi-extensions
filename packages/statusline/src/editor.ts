import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { labels, presets, separator, sides, type Layout, type Line } from "./layout.ts";
import { cell, navigation, navStep, pair, panel, plainLine, viewport } from "@nothankyouzzz/pi-kit/extension";
import { render } from "./render.ts";
import type { Snapshot } from "./values.ts";

export function draft(initial: Layout, available: Iterable<string>) {
	const layout: Layout = structuredClone({ lines: initial.lines, separator: initial.separator });
	const ids = [...new Set([...sides(layout).flat(), ...labels.keys(), ...available])];
	const separators = [...new Set([separator, " │ ", " • ", "  ", " / ", layout.separator])];
	const choices = new Map(Object.entries(presets));
	const last = new Map<string, { side: number; pos: number }>();
	let second: Line = { left: [], right: [] };

	function preset() {
		const value = JSON.stringify(layout.lines);
		for (const [name, lines] of choices) if (JSON.stringify(lines) === value) return name;
		return "custom";
	}

	function cyclePreset(delta: number) {
		const name = preset();
		if (name === "custom") choices.set("custom", structuredClone(layout.lines));
		const names = [...choices.keys()];
		const next = names[(names.indexOf(name) + delta + names.length) % names.length];
		layout.lines = structuredClone(choices.get(next)!);
		second = { left: [], right: [] };
		last.clear();
	}

	function toggleLines() {
		if (layout.lines.length === 2) {
			second = layout.lines.pop()!;
		} else {
			const unused = (id: string) => !layout.lines[0].left.includes(id) && !layout.lines[0].right.includes(id);
			layout.lines.push({ left: second.left.filter(unused), right: second.right.filter(unused) });
		}
	}

	function cycleSeparator(delta: number) {
		layout.separator = separators[(separators.indexOf(layout.separator) + delta + separators.length) % separators.length];
	}

	function change(id: string, action: "toggle" | "side" | "order", delta = 1) {
		const groups = sides(layout);
		const from = groups.findIndex(g => g.includes(id));
		if (from < 0) {
			const saved = last.get(id);
			const dest = groups[saved?.side ?? 0] ?? groups[0];
			dest.splice(saved?.pos ?? dest.length, 0, id);
			return;
		}
		const group = groups[from];
		const pos = group.indexOf(id);
		group.splice(pos, 1);
		if (action === "toggle") last.set(id, { side: from, pos });
		else if (action === "side") groups[(from + delta + groups.length) % groups.length].push(id);
		else group.splice(Math.max(0, pos + delta), 0, id);
	}

	return { layout, ids, preset, cyclePreset, toggleLines, cycleSeparator, change };
}

const controls = ["Preset", "Lines", "Separator"];
const separatorLabels = new Map([[separator, "Dot  ·"], [" │ ", "Bar  │"], [" • ", "Bullet  •"], [" / ", "Slash  /"]]);
const title = (s: string) => s[0].toUpperCase() + s.slice(1);
type Draft = ReturnType<typeof draft>;
type Hit = { id: string; x: number; end: number };
type Row = { text: string; hits: Hit[] };

function settingValues(edit: Draft) {
	const sep = edit.layout.separator;
	return [title(edit.preset()), edit.layout.lines.length === 2 ? "Two" : "One",
		separatorLabels.get(sep) ?? (sep.trim() || (sep ? sep.length + " spaces" : "None"))];
}

function fields(edit: Draft) {
	const groups = sides(edit.layout);
	const enabled = new Set(groups.flat());
	const hidden = edit.ids.filter(id => !enabled.has(id));
	return { groups, hidden, order: [...controls, ...enabled, ...hidden] };
}

// Pack whole items, not substrings, so selection, wrapping and mouse targets
// all use the same positions. Don't change a label's width when it gets focus.
function placement(edit: Draft, live: Snapshot, theme: Theme, width: number, focus: string) {
	const { groups, hidden } = fields(edit);
	const dim = (s: string) => theme.fg("dim", s);
	const muted = (s: string) => theme.fg("muted", s);
	const accent = (s: string) => theme.fg("accent", s);
	const selected = (s: string) => theme.bg("selectedBg", theme.bold(accent(s)));
	const blank = (): Row => ({ text: "", hits: [] });
	const rows: Row[] = [];
	const values = settingValues(edit);

	const settings = controls.map((id, i) => {
		const value = values[i];
		return focus === id ? selected(" › " + id + "  ‹ " + value + " › ") : muted("   " + id + "    ") + value + "   ";
	});
	const combined = settings.reduce((n, item) => n + visibleWidth(item), 0);
	const gap = Math.min(7, Math.floor((width - combined) / 2));
	if (gap < 1) {
		for (const [i, id] of controls.entries()) rows.push({ text: settings[i], hits: [{ id, x: 0, end: width }] });
	} else {
		const row = blank();
		for (const [i, id] of controls.entries()) {
			const x = visibleWidth(row.text);
			row.text += settings[i];
			row.hits.push({ id, x, end: visibleWidth(row.text) });
			if (i < 2) row.text += " ".repeat(gap);
		}
		rows.push(row);
	}

	const narrow = width < 52;
	function lane(ids: string[], group: string, side: string) {
		const prefix = narrow ? cell(muted(group + (side ? side[0] : "")), 5) : cell(theme.bold(group), 9) + cell(muted(side), 7);
		const indent = visibleWidth(prefix);
		let row = { ...blank(), text: prefix };
		for (const id of ids) {
			const label = labels.get(id) ?? id;
			const active = focus === id;
			const size = Math.min(Math.max(1, width - indent), visibleWidth(label) + 3);
			const glue = row.hits.length ? dim(" · ") : "";
			if (row.hits.length && visibleWidth(row.text) + visibleWidth(glue) + size > width) {
				rows.push(row);
				row = { ...blank(), text: " ".repeat(indent) };
			}
			if (row.hits.length) row.text += glue;
			const x = visibleWidth(row.text);
			const name = cell((active ? "› " : "  ") + label, size);
			row.text += active ? selected(name) : !live.values.has(id) ? dim(name) : side ? name : muted(name);
			row.hits.push({ id, x, end: x + size });
		}
		if (!ids.length) row.text += dim("  —");
		rows.push(row);
	}
	for (const [i, group] of groups.entries()) {
		const left = i % 2 === 0;
		const n = Math.floor(i / 2) + 1;
		if (left) rows.push(blank());
		lane(group, narrow ? String(n) : left ? "Line " + n : "", left ? "Left" : "Right");
	}
	if (hidden.length) {
		rows.push(blank());
		lane(hidden, narrow ? "Off" : "Hidden", "");
	}
	return rows;
}

function description(edit: Draft, live: Snapshot, focus: string) {
	switch (focus) {
		case "Preset":
			switch (edit.preset()) {
				case "minimal": return "One line for the project, model and context.";
				case "balanced": return "Project and model above context, usage and speed.";
				case "performance": return "Timing, token counts and cost at a glance.";
				default: return "Custom layout. Cycle back to Custom to restore this draft.";
			}
		case "Lines": return "One or two lines. Empty groups collapse automatically.";
		case "Separator": return "Separates adjacent components. Missing values leave no extra separators.";
	}
	const value = plainLine(live.values.get(focus) ?? "");
	return (labels.get(focus) ?? focus) + "   " + (value || "Waiting for data");
}

export function editLayout(ctx: ExtensionCommandContext, initial: Layout, snapshot: () => Snapshot) {
	const edit = draft(initial, snapshot().values.keys());
	const { layout } = edit;
	return ctx.ui.custom<Layout | undefined>((tui, theme, keys, done) => {
		let focus = controls[0];
		let page = 1;
		let hits: (Hit[] | undefined)[] = [];
		function step(n: number) {
			const { order } = fields(edit);
			const at = order.indexOf(focus) + n;
			focus = order[Math.abs(n) === 1 ? (at + order.length) % order.length : Math.max(0, Math.min(at, order.length - 1))];
		}
		function handleInput(data: string) {
			const command = navigation(data, keys);
			if (command === "cancel") return done(undefined);
			if (command === "confirm") return done(layout);
			const left = matchesKey(data, "left");
			const back = matchesKey(data, "shift+tab");
			const tab = back || matchesKey(data, "tab");
			const space = matchesKey(data, "space");
			if (command) step(navStep(command, page));
			else if (left || matchesKey(data, "right") || space || tab) {
				const delta = left || back ? -1 : 1;
				if (focus === "Preset") edit.cyclePreset(delta);
				else if (focus === "Lines") edit.toggleLines();
				else if (focus === "Separator") edit.cycleSeparator(delta);
				else if (space || !fields(edit).hidden.includes(focus)) edit.change(focus, space ? "toggle" : tab ? "side" : "order", delta);
			} else return;
			tui.requestRender();
		}
		return {
			invalidate() { hits = []; },
			handleInput,
			handleMouse(event) {
				if (event.type === "wheel" && event.wheelDelta) step(Math.sign(event.wheelDelta));
				else if (event.type === "click" && event.button === "left") {
					const item = hits[event.y]?.find(hit => event.x >= hit.x && event.x < hit.end);
					if (!item) return;
					focus = item.id;
				} else return;
				tui.requestRender();
				return { handled: true };
			},
			render(width) {
				const height = Math.max(1, tui.terminal.rows - 2);
				if (width < 1) return [];
				const live = snapshot();
				const framed = width >= 28 && height >= 7;
				const pad = framed && width >= 62 ? 1 : 0;
				const inner = width - (framed ? 4 : 0) - 2 * pad;
				const dim = (s: string) => theme.fg("muted", s);
				const rule = theme.fg("borderMuted", "─".repeat(inner));
				const head: string[] = [];
				const foot: string[] = [];
				const preview = render(layout, live, theme, inner);
				if (height >= 10 && width >= 28) {
					const right = inner + " columns";
					head.push(pair(theme.bold("Live preview"), dim(right), inner));
					head.push(...(preview.length ? preview : [dim("No visible components")]), rule);
				}
				if (height >= 15 && framed) foot.push(rule, dim(description(edit, live, focus)));
				const capacity = Math.max(1, height - head.length - foot.length - (framed ? 3 : 0));
				const rows = width >= 28 ? placement(edit, live, theme, inner, focus)
					: fields(edit).order.map((id, i) => ({
						text: (id === focus ? "› " : "  ") + (labels.get(id) ?? id) +
							(i < controls.length ? " " + settingValues(edit)[i] : ""), hits: [{ id, x: 0, end: width }],
					}));
				const cursor = rows.findIndex(row => row.hits.some(item => item.id === focus));
				const { start, end } = viewport(rows.length, cursor - Math.floor(capacity / 2), capacity);
				const visible = rows.slice(start, end);
				page = Math.max(1, visible.reduce((n, r) => n + r.hits.length, 0) - 1);
				hits = [];
				const x = framed ? 2 + pad : 0;
				visible.forEach((row, i) => {
					hits[head.length + (framed ? 1 : 0) + i] = row.hits.map(hit => ({ id: hit.id, x: x + hit.x, end: x + hit.end }));
				});
				const body = [...head, ...visible.map(row => row.text), ...foot];
				if (!framed) return body.map(line => truncateToWidth(line, width, "…"));
				const action = controls.includes(focus) ? "←→ change" :
					fields(edit).hidden.includes(focus) ? "Space show" : "←→ reorder   Tab move   Space hide";
				const hint = theme.fg("muted", " ".repeat(pad) + (inner >= 74 ?
					"↑↓ select   " + action + "   Enter save   Esc cancel" :
					inner >= 53 ? "↑↓ ←→  Tab move  Space toggle  Enter save  Esc cancel" :
					inner >= 34 ? "↑↓ ←→   Space   Tab   Enter   Esc" : "↑↓ ←→ · Enter · Esc"));
				return panel({ theme, width, body: body.map(line => " ".repeat(pad) + cell(line, inner)), title: "Statusline", hint });
			},
		};
	}, {
		overlay: true, overlayOptions: { width: 98, margin: 1 },
		blocked: { kind: "question", message: "Edit statusline layout" },
	});
}
