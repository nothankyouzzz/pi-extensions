import { cell, plainLine } from "@nothankyouzzz/pi-kit/extension";
import type { TrackedChange } from "./checkpoints.ts";

export function isRestorable(change: TrackedChange): boolean {
	return change.before !== undefined;
}

export function describeChange(change: TrackedChange): string {
	return isRestorable(change) ? "restorable" : "review only · new file";
}

export function listText(changes: readonly TrackedChange[], enabled: boolean): string {
	const header = enabled
		? `Rewind is on · memory only · ${changes.length} tracked change${changes.length === 1 ? "" : "s"}`
		: `Rewind is off · ${changes.length ? `${changes.length} earlier change${changes.length === 1 ? "" : "s"} available for review` : "no checkpoints"}`;
	const lines = [header];
	if (!changes.length) {
		lines.push(enabled ? "No edit or write changes captured yet." : "Use /rewind on before making edits. History is memory only.");
		return lines.join("\n");
	}
	for (const change of changes) {
		const id = `#${change.id}`;
		const turn = `turn ${change.turn}`;
		const tool = change.tool.padEnd(10);
		const status = describeChange(change);
		lines.push(`${cell(id, 4)}  ${cell(turn, 8)}  ${cell(tool, 10)}  ${cell(plainLine(change.path), 40)}  ${status}`);
	}
	return lines.join("\n");
}
