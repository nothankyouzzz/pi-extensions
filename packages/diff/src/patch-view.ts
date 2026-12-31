import { viewport } from "@nothankyouzzz/pi-kit/extension";
import { safeDiffText, type ChangedFile, type PatchResult } from "./git.ts";

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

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

export function hunkRange(hunk: Hunk): string {
	if (hunk.newCount === 1) return `L${hunk.newStart}`;
	if (hunk.newCount > 1) return `L${hunk.newStart}–${hunk.newStart + hunk.newCount - 1}`;
	if (hunk.oldCount === 0) return `after L${hunk.newStart}`;
	const end = hunk.oldStart + hunk.oldCount - 1;
	return hunk.oldCount === 1 ? `old L${hunk.oldStart}` : `old L${hunk.oldStart}–${end}`;
}

type PatchState =
	| { status: "loading"; draft: boolean }
	| { status: "error"; reason: string }
	| { status: "ready"; result: PatchResult; lines: string[]; hunks: Hunk[] };

/** A single opening of a file. Reopening even a cached result gets a fresh
 * cursor. Only the current view retains split lines and the parsed index. */
export class PatchView {
	readonly file: ChangedFile;
	readonly controller = new AbortController();
	state: PatchState;
	offset = 0;
	page = 1;
	private total = 0;
	private cursor = -1;

	constructor(file: ChangedFile, draft: boolean) {
		this.file = file;
		this.state = { status: "loading", draft };
	}

	ready(result: PatchResult) {
		const lines = safeDiffText(result.text).split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (!lines.length) lines.push("(No textual diff.)");
		if (result.truncated) lines.push("… patch truncated (output limit reached) …");
		this.state = { status: "ready", result, lines, hunks: parseHunks(lines) };
	}

	get hunks() { return this.state.status === "ready" ? this.state.hunks : []; }

	get activeHunk() {
		return this.cursor >= 0 ? this.cursor : this.hunks.findLastIndex(hunk => hunk.index <= this.offset);
	}

	layout(total: number, height: number) {
		this.total = total;
		this.page = Math.max(1, height);
		// After a resize keep the selected hunk, not its old clamped offset.
		const top = this.hunks[this.cursor]?.index ?? this.offset;
		const window = viewport(total, top, this.page);
		this.offset = window.start;
		return window;
	}

	scroll(to: number) {
		const next = viewport(this.total, to, this.page).start;
		if (next !== this.offset) this.cursor = -1;
		this.offset = next;
	}

	jump(direction: 1 | -1) {
		if (this.state.status !== "ready") return "";
		const { hunks } = this.state;
		if (!hunks.length) return "No hunks in this patch.";
		const next = this.activeHunk + direction;
		if (next < 0) return "First hunk.";
		if (next >= hunks.length) return "Last hunk.";
		// Several hunks may fit on the same screen, including the last one.
		this.cursor = next;
		this.offset = viewport(this.total, hunks[next].index, this.page).start;
		return "";
	}
}
