import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeybindingsManager, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import type { StoredActivity } from "./store.ts";
import { ActivityStore } from "./store.ts";

const symbols: Record<StoredActivity["state"], string> = {
	running: "●",
	pending: "○",
	waiting: "!",
	done: "✓",
	failed: "✕",
	removed: "·",
};

const tones: Record<StoredActivity["state"], "accent" | "warning" | "success" | "error" | "dim"> = {
	running: "accent",
	pending: "dim",
	waiting: "warning",
	done: "success",
	failed: "error",
	removed: "dim",
};

const keyOf = (entry: Pick<StoredActivity, "source" | "id">) => `${entry.source}\0${entry.id}`;

export interface ActivityPanelView {
	store: ActivityStore;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	done(): void;
	initialSource?: string;
	inspect?(entry: StoredActivity): Promise<void>;
	canInspect?(source: string): boolean;
}

/** A live list. Follow the newest row until the user scrolls away; then keep the same activity selected. */
export function activityPanel(view: ActivityPanelView) {
	const { store, theme, keys, redraw, done } = view;
	let filter = view.initialSource;
	let index = 0;
	let page = 1;
	let follow = true;
	let selectedKey: string | undefined;
	let length = 0;
	const unsubscribe = store.subscribe(redraw);

	function rows() {
		return store.list(filter);
	}

	function selected() {
		return rows()[index];
	}

	function setIndex(next: number) {
		const list = rows();
		index = Math.max(0, Math.min(list.length - 1, next));
		const current = list[index];
		selectedKey = current ? keyOf(current) : undefined;
	}

	function move(delta: number) {
		if (!length) return;
		follow = false;
		setIndex(index + delta);
		if (index === 0 && delta < 0) follow = true;
	}

	function cycleFilter() {
		const sources = [...new Set([...(filter ? [filter] : []), ...store.sources()])].sort();
		const options: (string | undefined)[] = [undefined, ...sources];
		const at = options.indexOf(filter);
		filter = options[(at + 1) % options.length];
		follow = true;
		index = 0;
		selectedKey = undefined;
	}

	function renderRow(entry: StoredActivity, active: boolean, inner: number) {
		const tone = theme.fg(tones[entry.state], symbols[entry.state]);
		const marker = active ? theme.fg("accent", "› ") : "  ";
		if (inner < 18) return (active ? theme.fg("accent", "›") : " ") + tone + " " + plainLine(entry.label);
		if (inner < 32) {
			const detail = active && entry.detail ? theme.fg("muted", " · " + plainLine(entry.detail)) : "";
			return marker + tone + " " + plainLine(entry.label) + detail;
		}
		const detail = entry.detail ? theme.fg("muted", " · " + plainLine(entry.detail)) : "";
		return marker + tone + " " + theme.fg(tones[entry.state], cell(entry.state, 7)) + " " +
			theme.fg("muted", cell(plainLine(entry.source), 10)) + " " + plainLine(entry.label) + detail;
	}

	function render(width: number) {
		const height = Math.max(1, Math.min(28, view.height()));
		const inner = width >= 8 ? width - 4 : width;
		const list = rows();
		length = list.length;
		if (follow) {
			index = 0;
			selectedKey = list[0] ? keyOf(list[0]) : undefined;
		} else if (selectedKey) {
			const found = list.findIndex(entry => keyOf(entry) === selectedKey);
			if (found >= 0) index = found;
			else setIndex(index);
		} else {
			setIndex(index);
		}
		index = Math.max(0, Math.min(list.length - 1, index));
		if (list[index]) selectedKey = keyOf(list[index]);
		page = Math.max(1, height - 4);
		const range = viewport(list.length, index - Math.floor(page / 2), page);
		const body: string[] = [];
		if (!list.length) body.push(theme.fg("dim", filter ? `No ${filter} activity yet.` : "No activity yet."));
		for (let i = range.start; i < range.end; i++) body.push(renderRow(list[i], i === index, Math.max(1, inner)));
		const more = list.length > page;
		const controls = more ? [`${range.start + 1}–${range.end}/${list.length}`, "↑↓ scroll", "PgUp/PgDn"] : ["↑↓ scroll"];
		const open = list[index] && view.canInspect?.(list[index].source) ? ["Enter inspect"] : [];
		const hint = [...open, ...controls, "f source", "Esc close"].join("   ");
		return panel({
			theme, width,
			title: `Activity${filter ? ` · ${filter}` : ""} · ${list.length}`,
			body,
			hint,
		}).slice(0, height);
	}

	function handleInput(data: string) {
		const nav = navigation(data, keys);
		if (quitPanel(data) || nav === "cancel") return done();
		if (matchesKey(data, "f")) {
			cycleFilter();
			redraw();
			return;
		}
		if (!length) return;
		if (nav === "confirm") {
			const entry = selected();
			if (entry && view.inspect) void view.inspect(entry);
			return;
		}
		if (matchesKey(data, "home")) {
			follow = true;
			setIndex(0);
		} else if (matchesKey(data, "end")) {
			follow = false;
			setIndex(length - 1);
		} else {
			const step = navStep(nav, page);
			if (step) move(step);
			else return;
		}
		redraw();
	}

	function handleMouse(event: TuiMouseEvent) {
		if (event.type !== "wheel" || !event.wheelDelta) return;
		follow = false;
		setIndex(index + event.wheelDelta);
		return { handled: true, render: true };
	}

	return {
		render,
		handleInput,
		handleMouse,
		invalidate() {},
		selected,
		dispose: unsubscribe,
	};
}

type Lookup = (source: string) => ((ctx: ExtensionCommandContext, id: string) => Promise<void>) | undefined;

export async function showActivity(store: ActivityStore, ctx: ExtensionCommandContext, source?: string, lookup?: Lookup) {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		if (ctx.hasUI) ctx.ui.notify("/activity requires interactive Pi.", "warning");
		return;
	}
	let inspecting = false;
	await ctx.ui.custom<void>((tui, theme, keys, done) => activityPanel({
		store, theme, keys, done,
		height: () => tui.terminal.rows - 2,
		redraw: () => tui.requestRender(),
		initialSource: source,
		canInspect: name => !!lookup?.(name),
		async inspect(entry) {
			const open = lookup?.(entry.source);
			if (!open || inspecting) return;
			inspecting = true;
			try { await open(ctx, entry.id); }
			catch (error) { ctx.ui.notify(plainLine(error instanceof Error ? error.message : "Could not open activity."), "error"); }
			finally { inspecting = false; }
		},
	}), { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
}
