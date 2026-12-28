import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { labels, presets, separator, sides, type Layout, type Line } from "./layout.ts";
import { render, singleLine } from "./render.ts";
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

const title = (s: string) => s[0].toUpperCase() + s.slice(1);

export function editLayout(ctx: ExtensionCommandContext, initial: Layout, snapshot: () => Snapshot) {
	const edit = draft(initial, snapshot().values.keys());
	const { layout, ids } = edit;
	const settings = ["Preset", "Lines", "Separator"];
	const count = settings.length + ids.length;
	return ctx.ui.custom<Layout | undefined>((tui, theme, keys, done) => {
		let cursor = 0;
		let page = 1;
		function handleInput(data: string) {
			if (keys.matches(data, "tui.select.cancel")) return done(undefined);
			if (keys.matches(data, "tui.select.confirm")) return done(layout);
			const left = matchesKey(data, "left");
			const back = matchesKey(data, "shift+tab");
			const tab = back || matchesKey(data, "tab");
			const space = matchesKey(data, "space");
			if (keys.matches(data, "tui.select.down") || data === "j") cursor = (cursor + 1) % count;
			else if (keys.matches(data, "tui.select.up") || data === "k") cursor = (cursor + count - 1) % count;
			else if (keys.matches(data, "tui.select.pageDown")) cursor = Math.min(count - 1, cursor + page);
			else if (keys.matches(data, "tui.select.pageUp")) cursor = Math.max(0, cursor - page);
			else if (left || matchesKey(data, "right") || space || tab) {
				const delta = left || back ? -1 : 1;
				if (cursor === 0) edit.cyclePreset(delta);
				else if (cursor === 1) edit.toggleLines();
				else if (cursor === 2) edit.cycleSeparator(delta);
				else edit.change(ids[cursor - settings.length], space ? "toggle" : tab ? "side" : "order", delta);
			} else return;
			tui.requestRender();
		}
		return {
			invalidate() {},
			handleInput,
			render(width) {
				const height = Math.max(1, tui.terminal.rows - 2);
				const live = snapshot();
				const preview = render(layout, live, theme, width);
				const dim = (s: string) => theme.fg("dim", s);
				const accent = (s: string) => theme.fg("accent", s);
				const rule = theme.fg("border", "─".repeat(width));
				const header = [
					theme.bold(accent(" Statusline")) + dim(width < 50 ? "   Enter save · Esc cancel" : "   Live preview    ·    Enter save    Esc cancel"),
					...(preview.length ? preview : [dim(" No visible components")]),
					rule,
				];
				const groups = sides(layout);
				const format = (label: string, value: string, example = "") => {
					const w = width < 50 ? 15 : 21;
					const name = truncateToWidth(label, w - 1, "…", true);
					return name + " " + value.padEnd(13) + dim(example);
				};
				const sepName = layout.separator.trim() || layout.separator.length + " spaces";
				const rows = [
					format(settings[0], title(edit.preset())),
					format(settings[1], String(layout.lines.length)),
					format(settings[2], sepName),
					...ids.map(id => {
						const side = groups.findIndex(g => g.includes(id));
						const enabled = side !== -1;
						const place = enabled ? `${1 + (side >> 1)} ${side % 2 ? "Right" : "Left "} · ${groups[side].indexOf(id) + 1}` : "Hidden";
						const label = (enabled ? "✓ " : "  ") + (labels.get(id) ?? id);
						const example = singleLine(live.values.get(id) ?? "") || "—";
						return format(label, place, example);
					}),
				];
				const hint = cursor < settings.length ? " ←→ change" : width < 60
					? " Space toggle · Tab side · ←→ move" : " Space show/hide · Tab change side · ←→ reorder";
				const help = dim(hint + " · ↑↓ select");
				const compact = height < header.length + 2;
				page = Math.min(count, Math.max(1, height - (compact ? 0 : header.length + 1)));
				const start = Math.min(Math.max(0, cursor - Math.floor(page / 2)), count - page);
				const body = rows.slice(start, start + page).map((text, i) =>
					start + i === cursor ? accent(" › " + text) : "   " + text);
				const lines = compact ? body : [...header, ...body, help];
				return lines.map(line => visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line);
			},
		};
	}, {
		overlay: true, overlayOptions: { width: "100%", anchor: "center" },
		blocked: { kind: "question", message: "Edit statusline layout" },
	});
}
