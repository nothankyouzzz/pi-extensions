import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, tabs, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { buildDraftQuestion, fileCountText } from "./format.ts";
import { hunkRange, PatchView } from "./patch-view.ts";
import {
	MAX_FILES, loadPatch, modeCountLabel, safeDiffText,
	type ChangeSnapshotOk, type ChangedFile, type Mode, type ModeChanges, type PatchResult,
} from "./git.ts";

export interface DraftRequest {
	type: "draft" | "select";
	text: string;
	label: string;
}

export interface DiffPanelControls {
	showDetails?: boolean;
	canSelect?: boolean;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(result?: DraftRequest): void;
}

const modeOrder: readonly Mode[] = ["working", "staged", "branch"];
const modeNames: Record<Mode, string> = { working: "Working", staged: "Staged", branch: "Branch" };
const MAX_CACHED_PATCHES = 32;
const SPLIT_MIN_INNER = 72;
const SPLIT_MIN_HEIGHT = 8;

function statusText(file: ChangedFile): string {
	return file.untracked ? "?" : plainLine(file.status || "M").slice(0, 2) || "M";
}

function renderFileRow(file: ChangedFile, selected: boolean, width: number, theme: Theme): string {
	const marker = selected ? theme.fg("accent", "›") : " ";
	const status = statusText(file);
	const statusColor = file.untracked ? "warning" : status.startsWith("A") ? "success" : status.startsWith("D") ? "error" : "muted";
	const statusColored = selected ? theme.fg("accent", `[${status}]`) : theme.fg(statusColor, `[${status}]`);
	const path = plainLine(file.path) || "(unnamed)";
	const pathColored = selected ? theme.bold(theme.fg("accent", path)) : path;
	const counts = fileCountText(file);
	const countsWidth = width >= 56 ? 14 : width >= 36 ? 10 : 0;
	const statusWidth = width >= 20 ? 4 : 0;
	const markerWidth = 2;
	const pathWidth = Math.max(1, width - markerWidth - (statusWidth ? statusWidth + 1 : 0) - (countsWidth ? countsWidth + 1 : 0));
	let line = marker + " ";
	if (statusWidth) line += cell(statusColored, statusWidth) + " ";
	line += cell(pathColored, pathWidth);
	if (countsWidth) {
		const countsColor = selected ? "accent" : "muted";
		line += " " + cell(theme.fg(countsColor, counts), countsWidth, "right");
	}
	return cell(line, width);
}

function stylePatchLine(line: string, theme: Theme): string {
	const safe = line.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
	if (!safe) return "";
	if (safe.startsWith("+++") || safe.startsWith("---")) return theme.bold(theme.fg("muted", safe));
	if (
		safe.startsWith("diff --git") || safe.startsWith("index ") || safe.startsWith("new file") ||
		safe.startsWith("deleted file") || safe.startsWith("old mode") || safe.startsWith("new mode") ||
		safe.startsWith("similarity ") || safe.startsWith("rename ")
	) {
		return theme.fg("muted", safe);
	}
	if (safe.startsWith("@@")) return theme.fg("accent", safe);
	if (safe.startsWith("+")) return theme.fg("success", safe);
	if (safe.startsWith("-")) return theme.fg("error", safe);
	if (safe.startsWith("Binary files") || safe.startsWith("GIT binary patch")) return theme.fg("warning", safe);
	if (safe === "(No textual diff.)" || safe.startsWith("… patch truncated")) return theme.fg("muted", safe);
	return safe;
}

export function createDiffPanel(
	snapshot: ChangeSnapshotOk,
	initialMode: Mode,
	controls: DiffPanelControls,
): Component & { dispose(): void } {
	const { theme, keys } = controls;
	let modeIndex = Math.max(0, modeOrder.indexOf(initialMode));
	let selected = 0;
	let listOffset = 0;
	let patch: PatchView | undefined;
	let detailsOpen = controls.showDetails ?? false;
	let notice = "";
	let listPage = 1;
	let listRowsTotal = 0;
	let disposed = false;
	const patchCache = new Map<string, PatchResult>();
	const hitFiles = new Map<number, number>();

	const currentMode = () => snapshot.modes[modeOrder[modeIndex]];

	function clearPatch() {
		patch?.controller.abort();
		patch = undefined;
		notice = "";
	}

	function dispose() {
		disposed = true;
		clearPatch();
	}

	function closePanel(result?: DraftRequest) {
		if (disposed) return;
		dispose();
		controls.close(result);
	}

	function resetList() {
		clearPatch();
		selected = 0;
		listOffset = 0;
		detailsOpen = controls.showDetails ?? false;
		hitFiles.clear();
	}

	function switchMode(nextIndex: number) {
		const next = ((nextIndex % modeOrder.length) + modeOrder.length) % modeOrder.length;
		if (next === modeIndex) return;
		modeIndex = next;
		resetList();
		controls.redraw();
	}

	function revealRow(row: number) {
		const page = Math.max(1, listPage);
		if (row < listOffset) listOffset = row;
		else if (row >= listOffset + page) listOffset = row - page + 1;
		if (listOffset < 0) listOffset = 0;
	}

	function selectFile(index: number) {
		const mode = currentMode();
		if (!mode.available || !mode.files.length) return;
		selected = Math.max(0, Math.min(index, mode.files.length - 1));
		revealRow(selected);
		notice = "";
		controls.redraw();
	}

	function moveSelection(delta: number) {
		const mode = currentMode();
		if (!mode.available || !mode.files.length) return;
		selectFile(selected + delta);
	}

	function finishDraft(mode: ModeChanges, file: ChangedFile, result: PatchResult) {
		const text = buildDraftQuestion(mode, file, result);
		const label = plainLine(file.path) || "(unnamed)";
		closePanel({ type: "draft", text, label });
	}

	async function openSelected(draft = false) {
		const mode = currentMode();
		const file = mode.files[selected];
		if (!mode.available || !file) return;
		const target = new PatchView(file, draft);
		patch = target;
		notice = "";
		hitFiles.clear();

		const key = `${mode.mode}\0${file.path}`;
		let result = patchCache.get(key);
		if (!result) {
			controls.redraw();
			try {
				result = await loadPatch(snapshot.repo, mode.mode, file, { signal: target.controller.signal });
			} catch (error) {
				result = { ok: false, text: "", truncated: false, reason: plainLine(error instanceof Error ? error.message : "Could not load this patch.") };
			}
			// Returning to the list, reopening a file or closing the panel
			// all invalidate this particular opening, even for the same path.
			if (patch !== target) return;
			if (!result.ok) {
				notice = "";
				target.state = { status: "error", reason: result.reason ?? "Could not load this patch." };
				controls.redraw();
				return;
			}
			if (patchCache.size >= MAX_CACHED_PATCHES) patchCache.delete(patchCache.keys().next().value!);
			patchCache.set(key, result);
		}
		if (target.state.status === "loading" && target.state.draft) {
			finishDraft(mode, file, result);
			return;
		}
		target.ready(result);
		controls.redraw();
	}

	function askCurrent(view: PatchView) {
		if (view.state.status === "ready") return finishDraft(currentMode(), view.file, view.state.result);
		if (view.state.status === "loading") view.state.draft = true;
		else notice = "No diff available to ask about.";
		controls.redraw();
	}

	function scrollPatch(view: PatchView, next: number) {
		view.scroll(next);
		notice = "";
		controls.redraw();
	}

	function scrollListBy(delta: number) {
		const page = Math.max(1, listPage);
		listOffset = viewport(listRowsTotal, listOffset + delta, page).start;
		controls.redraw();
	}

	function metaLines(view: PatchView, width: number): string[] {
		const { file, state } = view;
		const kind = file.untracked ? "untracked" : file.binary ? "binary" : file.kind;
		const description = state.status === "ready"
			? `${state.lines.length} lines · ${state.hunks.length} hunk${state.hunks.length === 1 ? "" : "s"}${state.result.truncated ? " · partial" : ""}`
			: state.status === "loading" ? "loading…" : "unavailable";
		const entries: Array<[string, string]> = [
			["status", `${statusText(file)} · ${kind} · ${fileCountText(file)}`],
			["patch", description],
			["mode", plainLine(currentMode().label)],
			["path", plainLine(file.path) || "(unnamed)"],
		];
		const lines: string[] = [];
		for (const [label, value] of entries) {
			for (const line of wrapTextWithAnsi(plainLine(`${label}: ${value}`), Math.max(1, width))) {
				lines.push(theme.fg(label === "path" ? "accent" : "muted", line));
			}
		}
		return lines;
	}

	function modeHeader(inner: number): string {
		const labels = modeOrder.map(id => {
			const mode = snapshot.modes[id];
			return mode.available ? `${modeNames[id]} ${modeCountLabel(mode)}` : modeNames[id];
		});
		return cell(tabs(theme, labels, modeIndex), inner);
	}

	return {
		invalidate() {},
		dispose,
		handleInput(data) {
			if (disposed) return;
			const nav = navigation(data, keys);
			if (quitPanel(data)) {
				closePanel();
				return;
			}
			if (patch) {
				if (nav === "cancel") {
					clearPatch();
					return controls.redraw();
				}
				if (controls.canSelect && matchesKey(data, "s") && patch.state.status === "ready") {
					const { text, truncated } = patch.state.result;
					if (text.trim()) closePanel({ type: "select", text: safeDiffText(text),
						label: `Diff · ${plainLine(patch.file.path)}${truncated ? " (partial)" : ""}` });
					return;
				}
				if (matchesKey(data, "?")) return askCurrent(patch);
				if (matchesKey(data, "i")) {
					detailsOpen = !detailsOpen;
					notice = "";
					return controls.redraw();
				}
				if (matchesKey(data, "]") || matchesKey(data, "[")) {
					notice = patch.jump(matchesKey(data, "]") ? 1 : -1);
					return controls.redraw();
				}
				if (nav === "confirm" || matchesKey(data, "enter") || matchesKey(data, "space")) return;
				if (nav) return scrollPatch(patch, patch.offset + navStep(nav, patch.page));
				if (matchesKey(data, "home")) return scrollPatch(patch, 0);
				if (matchesKey(data, "end")) return scrollPatch(patch, Infinity);
				return;
			}
			if (nav === "cancel") return closePanel();
			if (matchesKey(data, "?")) return void openSelected(true);
			if (nav === "confirm" || matchesKey(data, "enter") || matchesKey(data, "space")) return void openSelected();
			if (matchesKey(data, "tab")) {
				switchMode(modeIndex + 1);
				return;
			}
			if (matchesKey(data, "shift+tab")) {
				switchMode(modeIndex - 1);
				return;
			}
			if (/^[1-3]$/.test(data)) {
				switchMode(Number(data) - 1);
				return;
			}
			if (nav) {
				moveSelection(navStep(nav, Math.max(1, listPage)));
				return;
			}
			if (matchesKey(data, "home")) {
				selectFile(0);
				return;
			}
			if (matchesKey(data, "end")) {
				selectFile(currentMode().files.length - 1);
			}
		},
		handleMouse(event) {
			if (disposed) return;
			if (event.type === "wheel" && event.wheelDelta) {
				if (patch) scrollPatch(patch, patch.offset + event.wheelDelta);
				else scrollListBy(event.wheelDelta);
				return { handled: true };
			}
			if (event.type === "click" && event.button === "left" && !patch) {
				const index = hitFiles.get(event.y);
				if (index !== undefined) {
					selected = index;
					revealRow(index);
					notice = "";
					void openSelected();
					return { handled: true };
				}
			}
		},
		render(width) {
			if (disposed || width <= 0) return [];
			const height = Math.max(1, controls.height());
			const framed = width >= 24 && height >= 6;
			const inner = framed ? width - 4 : width;
			if (inner <= 0) return [];
			const bodyHeight = framed ? Math.max(0, height - 3) : height;
			const showHeader = bodyHeight >= 2 && inner >= 8;
			const contentHeight = Math.max(0, bodyHeight - (showHeader ? 1 : 0));
			const page = Math.max(1, contentHeight);
			const mode = currentMode();
			hitFiles.clear();

			let content: string[] = [];
			const contentTop = (framed ? 1 : 0) + (showHeader ? 1 : 0);
			let title = `Diff · ${plainLine(mode.label)}`;
			let hint = "";

			if (!patch) {
				const files = mode.available ? mode.files : [];
				if (selected >= files.length) selected = Math.max(0, files.length - 1);
				const rows: string[] = [];
				if (!mode.available) {
					const reason = plainLine(mode.reason ?? "Unavailable.");
					for (const line of wrapTextWithAnsi(reason, inner)) rows.push(theme.fg("muted", line));
				} else {
					for (const [i, file] of files.entries()) rows.push(renderFileRow(file, i === selected, inner, theme));
					if (!files.length) {
						const empty = mode.reason ? plainLine(mode.reason) : "No changes.";
						for (const line of wrapTextWithAnsi(empty, inner)) rows.push(theme.fg("muted", line));
					}
					if (mode.omitted > 0) {
						const more = `… ${mode.omitted} more file${mode.omitted === 1 ? "" : "s"} not shown (limit ${MAX_FILES}).`;
						for (const line of wrapTextWithAnsi(more, inner)) rows.push(theme.fg("muted", line));
					}
					if (!mode.complete) {
						for (const line of wrapTextWithAnsi("… output limit reached; some changes may be missing.", inner)) {
							rows.push(theme.fg("muted", line));
						}
					}
					if (mode.note) {
						for (const line of wrapTextWithAnsi(plainLine(mode.note), inner)) rows.push(theme.fg("dim", line));
					}
				}
				listRowsTotal = rows.length;
				listPage = page;
				const window = viewport(rows.length, listOffset, page);
				listOffset = window.start;
				const visible = rows.slice(window.start, window.end);
				for (let offset = 0; offset < visible.length; offset++) {
					const row = window.start + offset;
					if (row < files.length) hitFiles.set(contentTop + offset, row);
				}
				content = visible;
				const range = rows.length > page ? `${window.start + 1}–${window.end}/${rows.length}` : "";
				if (framed) {
					const wide = [range, "Tab mode", "Enter open", "? ask", "q close"].filter(Boolean).join("   ");
					const short = [range, "Tab", "Enter", "?", "q"].filter(Boolean).join(" · ");
					hint = notice || (inner >= 60 ? wide : inner >= 28 ? short : "Tab · ? · q");
				}
			} else {
				title += ` · ${plainLine(patch.file.path)}`;
				const split = detailsOpen && framed && inner >= SPLIT_MIN_INNER && contentHeight >= SPLIT_MIN_HEIGHT;
				const leftWidth = split ? Math.min(30, Math.max(24, Math.floor(inner * 0.32))) : 0;
				const patchWidth = split ? Math.max(1, inner - leftWidth - 3) : inner;
				const { state, hunks } = patch;
				const rawLines = state.status === "ready" ? state.lines : undefined;
				const staticRows: string[] = [];
				if (state.status === "loading") {
					staticRows.push(theme.fg("muted", "Loading diff…"));
					if (state.draft) notice = "Loading diff for question…";
				} else if (state.status === "error") {
					for (const line of wrapTextWithAnsi(plainLine(state.reason), patchWidth)) staticRows.push(theme.fg("error", line));
				}
				const totalRows = rawLines ? rawLines.length : staticRows.length;
				const meta = detailsOpen ? metaLines(patch, split ? leftWidth : inner) : [];
				const details = split ? [] : meta.slice(0, contentHeight >= 4 ? Math.min(3, contentHeight - 2) : 0);
				const window = patch.layout(totalRows, contentHeight - details.length);
				const currentHunk = patch.activeHunk;
				const renderRow = (index: number, width: number) => rawLines
					? cell(stylePatchLine(rawLines[index] ?? "", theme), width)
					: cell(staticRows[index] ?? "", width);
				if (split) {
					const left = [...meta];
					if (hunks.length && left.length + 3 <= contentHeight) {
						left.push("", theme.fg("muted", `Hunks ${hunks.length}`));
						const room = Math.max(1, contentHeight - left.length);
						const start = Math.max(0, Math.min(currentHunk - Math.floor(room / 2), hunks.length - room));
						const end = Math.min(hunks.length, start + room);
						for (let index = start; index < end; index++) {
							const text = `${index === currentHunk ? "›" : " "} ${index + 1} ${hunkRange(hunks[index]!)}`;
							left.push(cell(index === currentHunk ? theme.fg("accent", text) : text, leftWidth));
						}
					}
					const right: string[] = [];
					for (let index = window.start; index < window.end; index++) right.push(renderRow(index, patchWidth));
					content = [];
					const count = Math.min(contentHeight, Math.max(left.length, right.length));
					for (let index = 0; index < count; index++) {
						content.push(cell(left[index] ?? "", leftWidth) + " " + theme.fg("border", "│") + " " + cell(right[index] ?? "", patchWidth));
					}
				} else {
					const visible: string[] = [];
					for (let index = window.start; index < window.end; index++) visible.push(renderRow(index, inner));
					content = [...details, ...visible];
				}
				const hunkLabel = currentHunk >= 0 ? `H${currentHunk + 1}/${hunks.length} ${hunkRange(hunks[currentHunk]!)}` : "";
				if (currentHunk >= 0) title += ` · ${hunkRange(hunks[currentHunk]!)}`;
				const range = totalRows > patch.page ? `${window.start + 1}–${window.end}/${totalRows}` : "";
				if (framed) {
					const wide = [range, hunkLabel, "↑↓", detailsOpen ? "i hide" : "i info", "[ ]", controls.canSelect && "s select", "? ask", "Esc", "q"]
						.filter(Boolean).join("   ");
					const short = [range, "i", "[ ]", controls.canSelect && "s", "? ask", "Esc", "q"]
						.filter(Boolean).join(" · ");
					hint = notice || (inner >= 60 && visibleWidth(wide) <= inner ? wide
						: inner >= 28 && visibleWidth(short) <= inner ? short
						: inner >= 28 ? "↑↓ · i · [ ] · ? · Esc" : "↑↓ · i · ?");
				}
			}

			const header = showHeader ? modeHeader(inner) : undefined;
			if (!framed) {
				const lines = header ? [cell(header, inner), ...content] : content;
				return lines.slice(0, height).map(line => cell(line, inner));
			}
			const body = header ? [cell(header, inner), ...content] : content;
			return panel({
				theme,
				width,
				title,
				body: body.map(line => cell(line, inner)),
				hint,
			});
		},
	};
}
