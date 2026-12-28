import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, tabs, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { buildDraftQuestion, fileCountText } from "./format.ts";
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
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface ReadyState { status: "ready"; result: PatchResult }
interface LoadingState { status: "loading" }
interface ErrorState { status: "error"; reason: string }
type PatchState = ReadyState | LoadingState | ErrorState;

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
		const countsColor = selected ? "accent" : file.untracked || file.binary ? "muted" : "muted";
		line += " " + cell(theme.fg(countsColor, counts), countsWidth, "right");
	}
	return cell(line, width);
}

interface Hunk { index: number; oldStart: number; oldCount: number; newStart: number; newCount: number }

function parseHunks(lines: readonly string[]): Hunk[] {
	const hunks: Hunk[] = [];
	const count = (value: string | undefined) => value === undefined ? 1 : Number(value);
	for (let index = 0; index < lines.length; index++) {
		const match = HUNK_HEADER.exec(lines[index] ?? "");
		if (!match) continue;
		const hunk = {
			index, oldStart: Number(match[1]), oldCount: count(match[2]),
			newStart: Number(match[3]), newCount: count(match[4]),
		};
		if ([hunk.oldStart, hunk.oldCount, hunk.newStart, hunk.newCount].every(value => Number.isFinite(value) && value >= 0)) {
			hunks.push(hunk);
		}
	}
	return hunks;
}

function hunkRange(hunk: Hunk): string {
	if (hunk.newCount === 1) return `L${hunk.newStart}`;
	if (hunk.newCount > 1) return `L${hunk.newStart}–${hunk.newStart + hunk.newCount - 1}`;
	if (hunk.oldCount === 0) return `after L${hunk.newStart}`;
	const end = hunk.oldStart + hunk.oldCount - 1;
	return hunk.oldCount === 1 ? `old L${hunk.oldStart}` : `old L${hunk.oldStart}–${end}`;
}

function hunkAt(hunks: readonly Hunk[], offset: number): number {
	let found = -1;
	for (let index = 0; index < hunks.length; index++) if (hunks[index]!.index <= offset) found = index;
	return found;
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
	let view: "list" | "patch" = "list";
	let patchFile: ChangedFile | undefined;
	let patchMode: Mode | undefined;
	let patchState: PatchState | undefined;
	let patchOffset = 0;
	let hunkCursor = -1;
	let pendingDraft = false;
	let detailsOpen = controls.showDetails ?? false;
	let notice = "";
	let listPage = 1;
	let patchPage = 1;
	let listRowsTotal = 0;
	let patchRowsTotal = 0;
	let disposed = false;
	let loadToken = 0;
	let activeAbort: AbortController | undefined;
	const patchCache = new Map<string, PatchResult>();
	let hitFiles = new Map<number, number>();
	let cachedPatchResult: PatchResult | undefined;
	let cachedPatchLines: string[] = [];
	let cachedHunks: Hunk[] = [];

	const currentMode = () => snapshot.modes[modeOrder[modeIndex]];

	function abortLoad() {
		activeAbort?.abort();
		activeAbort = undefined;
	}

	function closePanel(result?: DraftRequest) {
		if (disposed) return;
		disposed = true;
		abortLoad();
		loadToken++;
		controls.close(result);
	}

	function resetList() {
		abortLoad();
		loadToken++;
		selected = 0;
		listOffset = 0;
		view = "list";
		patchFile = undefined;
		patchMode = undefined;
		patchState = undefined;
		patchOffset = 0;
		hunkCursor = -1;
		pendingDraft = false;
		detailsOpen = controls.showDetails ?? false;
		notice = "";
		hitFiles = new Map();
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

	function openFile(file: ChangedFile, draft: boolean) {
		if (disposed) return;
		const mode = currentMode();
		if (!mode.available) return;
		view = "patch";
		patchFile = file;
		patchMode = mode.mode;
		patchOffset = 0;
		hunkCursor = -1;
		notice = "";
		hitFiles = new Map();
		pendingDraft = draft;
		abortLoad();
		const token = ++loadToken;
		const key = `${mode.mode}\0${file.path}`;
		const cached = patchCache.get(key);
		if (cached) {
			patchState = { status: "ready", result: cached };
			if (draft) finishDraft(mode, file, cached);
			else controls.redraw();
			return;
		}
		const controller = new AbortController();
		activeAbort = controller;
		patchState = { status: "loading" };
		controls.redraw();
		void loadPatch(snapshot.repo, mode.mode, file, { signal: controller.signal }).then(result => {
			if (disposed || token !== loadToken) return;
			activeAbort = undefined;
			if (!result.ok) {
				pendingDraft = false;
				notice = "";
				patchState = { status: "error", reason: result.reason ?? "Could not load this patch." };
				controls.redraw();
				return;
			}
			patchCache.set(key, result);
			while (patchCache.size > MAX_CACHED_PATCHES) {
				const oldest = patchCache.keys().next().value;
				if (typeof oldest !== "string") break;
				patchCache.delete(oldest);
			}
			patchState = { status: "ready", result };
			if (pendingDraft) {
				pendingDraft = false;
				finishDraft(mode, file, result);
			} else {
				notice = "";
				controls.redraw();
			}
		}).catch(error => {
			if (disposed || token !== loadToken) return;
			activeAbort = undefined;
			pendingDraft = false;
			notice = "";
			patchState = { status: "error", reason: plainLine(error instanceof Error ? error.message : "Could not load this patch.") };
			controls.redraw();
		});
	}

	function openSelected() {
		const mode = currentMode();
		if (!mode.available || !mode.files.length) return;
		const file = mode.files[Math.min(selected, mode.files.length - 1)];
		if (file) openFile(file, false);
	}

	function askSelected() {
		const mode = currentMode();
		if (!mode.available || !mode.files.length) return;
		const file = mode.files[Math.min(selected, mode.files.length - 1)];
		if (file) openFile(file, true);
	}

	function askCurrent() {
		if (!patchFile || !patchMode) return;
		const mode = snapshot.modes[patchMode];
		if (patchState?.status === "ready") finishDraft(mode, patchFile, patchState.result);
		else if (patchState?.status === "loading") {
			pendingDraft = true;
			notice = "Waiting for diff…";
			controls.redraw();
		} else {
			notice = "No diff available to ask about.";
			controls.redraw();
		}
	}

	function backToList() {
		abortLoad();
		loadToken++;
		pendingDraft = false;
		view = "list";
		patchFile = undefined;
		patchMode = undefined;
		patchState = undefined;
		patchOffset = 0;
		hunkCursor = -1;
		notice = "";
		controls.redraw();
	}

	function scrollPatch(next: number, preserveHunk = false) {
		const page = Math.max(1, patchPage);
		const previous = patchOffset;
		patchOffset = viewport(patchRowsTotal, next, page).start;
		if (!preserveHunk && patchOffset !== previous) hunkCursor = -1;
		notice = "";
		controls.redraw();
	}

	function scrollListBy(delta: number) {
		const page = Math.max(1, listPage);
		listOffset = viewport(listRowsTotal, listOffset + delta, page).start;
		controls.redraw();
	}

	function rawPatchLines(result: PatchResult): string[] {
		if (cachedPatchResult === result) return cachedPatchLines;
		const text = safeDiffText(result.text);
		let lines = text.split("\n");
		if (lines.length && lines[lines.length - 1] === "") lines.pop();
		if (!lines.length) lines = ["(No textual diff.)"];
		if (result.truncated) lines.push("… patch truncated (output limit reached) …");
		cachedPatchResult = result;
		cachedPatchLines = lines;
		cachedHunks = parseHunks(lines);
		return lines;
	}

	function currentHunks(result: PatchResult): Hunk[] {
		if (cachedPatchResult !== result) rawPatchLines(result);
		return cachedHunks;
	}

	function activeHunk(hunks: readonly Hunk[], offset: number): number {
		return hunkCursor >= 0 && hunkCursor < hunks.length ? hunkCursor : hunkAt(hunks, offset);
	}

	function jumpHunk(direction: 1 | -1) {
		if (patchState?.status !== "ready") return;
		const hunks = currentHunks(patchState.result);
		if (!hunks.length) {
			notice = "No hunks in this patch.";
			controls.redraw();
			return;
		}
		const at = activeHunk(hunks, patchOffset);
		const next = direction > 0 ? (at < 0 ? 0 : at + 1) : at - 1;
		if (next < 0 || next >= hunks.length) {
			notice = direction > 0 ? "Last hunk." : "First hunk.";
			controls.redraw();
			return;
		}
		hunkCursor = next;
		scrollPatch(hunks[next]!.index, true);
	}

	function metaLines(file: ChangedFile, state: PatchState | undefined, width: number, lineCount: number, hunkCount: number): string[] {
		const kind = file.untracked ? "untracked" : file.binary ? "binary" : file.kind;
		const patch = state?.status === "ready"
			? `${lineCount} lines · ${hunkCount} hunk${hunkCount === 1 ? "" : "s"}${state.result.truncated ? " · partial" : ""}`
			: state?.status === "loading" ? "loading…" : state?.status === "error" ? "unavailable" : "not loaded";
		const entries: Array<[string, string]> = [
			["status", `${statusText(file)} · ${kind} · ${fileCountText(file)}`],
			["patch", patch],
			["mode", plainLine(patchMode ? snapshot.modes[patchMode].label : "")],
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
		dispose() {
			if (disposed) return;
			disposed = true;
			abortLoad();
			loadToken++;
		},
		handleInput(data) {
			if (disposed) return;
			const nav = navigation(data, keys);
			if (quitPanel(data)) {
				closePanel();
				return;
			}
			if (view === "patch") {
				if (nav === "cancel") {
					backToList();
					return;
				}
				if (controls.canSelect && matchesKey(data, "s") && patchFile && patchState?.status === "ready") {
					const { text, truncated } = patchState.result;
					if (text.trim()) closePanel({ type: "select", text: safeDiffText(text),
						label: `Diff · ${plainLine(patchFile.path)}${truncated ? " (partial)" : ""}` });
					return;
				}
				if (matchesKey(data, "?")) {
					askCurrent();
					return;
				}
				if (matchesKey(data, "i")) {
					detailsOpen = !detailsOpen;
					notice = "";
					controls.redraw();
					return;
				}
				if (matchesKey(data, "]")) {
					jumpHunk(1);
					return;
				}
				if (matchesKey(data, "[")) {
					jumpHunk(-1);
					return;
				}
				if (nav === "confirm" || matchesKey(data, "enter") || matchesKey(data, "space")) return;
				if (nav) {
					scrollPatch(patchOffset + navStep(nav, Math.max(1, patchPage)));
					return;
				}
				if (matchesKey(data, "home")) {
					scrollPatch(0);
					return;
				}
				if (matchesKey(data, "end")) {
					scrollPatch(Infinity);
					return;
				}
				return;
			}
			if (nav === "cancel") {
				closePanel();
				return;
			}
			if (matchesKey(data, "?")) {
				askSelected();
				return;
			}
			if (nav === "confirm" || matchesKey(data, "enter") || matchesKey(data, "space")) {
				openSelected();
				return;
			}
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
				if (view === "list") scrollListBy(event.wheelDelta);
				else scrollPatch(patchOffset + event.wheelDelta);
				return { handled: true };
			}
			if (event.type === "click" && event.button === "left" && view === "list") {
				const index = hitFiles.get(event.y);
				if (index !== undefined) {
					selected = index;
					revealRow(index);
					notice = "";
					openSelected();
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
			hitFiles = new Map();

			let content: string[] = [];
			let contentTop = (framed ? 1 : 0) + (showHeader ? 1 : 0);
			let title = `Diff · ${plainLine(mode.label)}`;
			let hint = "";

			if (view === "list") {
				const files = mode.available ? mode.files : [];
				if (selected >= files.length) selected = Math.max(0, files.length - 1);
				const rows: string[] = [];
				if (!mode.available) {
					const reason = plainLine(mode.reason ?? "Unavailable.");
					for (const line of wrapTextWithAnsi(reason, inner)) rows.push(theme.fg("muted", line));
				} else {
					for (const file of files) rows.push(renderFileRow(file, false, inner, theme));
					if (files.length) {
						// Re-render the selected row with its highlight so only one row is styled as selected.
						const visibleSelected = Math.min(selected, files.length - 1);
						if (visibleSelected >= 0) rows[visibleSelected] = renderFileRow(files[visibleSelected], true, inner, theme);
					}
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
				const pMode = patchMode ? snapshot.modes[patchMode] : mode;
				title = `Diff · ${plainLine(pMode.label)} · ${plainLine(patchFile?.path ?? "")}`;
				const split = detailsOpen && framed && inner >= SPLIT_MIN_INNER && contentHeight >= SPLIT_MIN_HEIGHT;
				const leftWidth = split ? Math.min(30, Math.max(24, Math.floor(inner * 0.32))) : 0;
				const patchWidth = split ? Math.max(1, inner - leftWidth - 3) : inner;
				const staticRows: string[] = [];
				let rawLines: string[] | undefined;
				let hunks: Hunk[] = [];
				if (patchState?.status === "loading") {
					staticRows.push(theme.fg("muted", "Loading diff…"));
					if (pendingDraft) notice = "Loading diff for question…";
				} else if (patchState?.status === "error") {
					for (const line of wrapTextWithAnsi(plainLine(patchState.reason), patchWidth)) staticRows.push(theme.fg("error", line));
				} else if (patchState?.status === "ready") {
					rawLines = rawPatchLines(patchState.result);
					hunks = cachedHunks;
				} else {
					staticRows.push(theme.fg("muted", "No diff loaded."));
				}
				const totalRows = rawLines ? rawLines.length : staticRows.length;
				const meta = detailsOpen && patchFile
					? metaLines(patchFile, patchState, split ? leftWidth : inner, totalRows, hunks.length)
					: [];
				const details = split ? [] : meta.slice(0, contentHeight >= 4 ? Math.min(3, contentHeight - 2) : 0);
				patchRowsTotal = totalRows;
				patchPage = Math.max(1, contentHeight - details.length);
				// Resizing can shrink a view which previously fit the whole patch.
				// Re-anchor on the explicit hunk rather than its old clamped offset.
				const window = viewport(totalRows, hunks[hunkCursor]?.index ?? patchOffset, patchPage);
				patchOffset = window.start;
				const currentHunk = activeHunk(hunks, patchOffset);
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
				const range = totalRows > patchPage ? `${patchOffset + 1}–${Math.min(patchOffset + patchPage, totalRows)}/${totalRows}` : "";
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
