import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { separator, type Layout } from "./layout.ts";
import type { Snapshot } from "./values.ts";

// Preserve theme SGR colors, but not cursor controls or embedded line breaks.
export function singleLine(text: string) {
	return text.replace(/\x1b(?!\[[0-9;:]*m)|[\x00-\x1a\x1c-\x1f\x7f-\x9f]/g, " ").trim();
}

const priority: Record<string, number> = {
	session: 1, provider: 2, input: 3, output: 3, git: 4, speed: 5, cache: 6,
	thinking: 7, ttft: 8, tps: 9, usage: 10, quota: 10, cwd: 11, model: 12, context: 13,
};

function join(ids: string[], values: Map<string, string>, sep: string) {
	let text = "";
	let prev: string | undefined;
	for (const id of ids) {
		let glue = sep;
		if (sep === separator) {
			if ((prev === "cwd" && id === "git") || (prev === "provider" && id === "model")) glue = " ";
			if ((prev === "cwd" || prev === "git") && id === "session") glue = " • ";
		}
		text += (prev ? glue : "") + values.get(id);
		prev = id;
	}
	return text;
}

function columns(left: string[], right: string[], values: Map<string, string>, sep: string, width: number) {
	// Drop whole fields before clipping the last one. Preserve the project
	// basename rather than allowing a deep working directory to evict the model.
	const ids = [...left, ...right];
	const path = values.get("cwd");
	if (path && ids.length > 1 && ids.includes("cwd")) {
		const budget = Math.max(6, Math.floor(width * 0.45));
		const size = visibleWidth(path);
		if (size > budget) {
			const natural = visibleWidth(join(left, values, sep)) + visibleWidth(join(right, values, sep)) + (left.length && right.length ? 2 : 0);
			const limit = Math.max(budget, size - (natural - width));
			if (limit < size) values.set("cwd", "…" + sliceByColumn(path, size - limit + 1, limit - 1, true));
		}
	}
	const weight = (id: string) => Object.hasOwn(priority, id) ? priority[id] : 8;
	const drop = ids.reverse().sort((a, b) => weight(a) - weight(b));
	for (const id of drop) {
		const l = join(left, values, sep);
		const r = join(right, values, sep);
		const gap = width - visibleWidth(l) - visibleWidth(r);
		if (gap >= (l && r ? 2 : 0)) return r ? l + " ".repeat(gap) + r : l;
		if (left.length + right.length === 1) return truncateToWidth(l || r, width, "…");
		const side = left.includes(id) ? left : right;
		side.splice(side.indexOf(id), 1);
	}
	return "";
}

export function render(layout: Layout, snapshot: Snapshot, theme: Theme, width: number): string[] {
	if (width < 1) return [];
	const values = new Map<string, string>();
	for (const [id, text] of snapshot.values) {
		const clean = singleLine(text);
		if (clean && visibleWidth(clean)) values.set(id, clean);
	}
	const lines: string[] = [];
	for (const { left, right } of layout.lines) {
		const line = columns(left.filter(id => values.has(id)), right.filter(id => values.has(id)), values, layout.separator, width);
		if (line) lines.push(theme.fg("dim", line));
	}
	const notices = snapshot.notices.map(singleLine).filter(Boolean).join(" ");
	if (notices) lines.push(truncateToWidth(notices, width, "…"));
	return lines;
}
