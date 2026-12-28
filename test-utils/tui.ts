import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const plain = (s: string) => s;
export const theme = {
	fg: (_: string, text: string) => text, bg: (_: string, text: string) => text,
	bold: plain, dim: plain, italic: plain, underline: plain, inverse: plain, strikethrough: plain,
} as unknown as Theme;

export function assertFits(lines: readonly string[], width: number, height = Infinity) {
	assert.ok(lines.length <= height, `${lines.length} rows exceed ${height}`);
	for (const line of lines) {
		assert.doesNotMatch(line, /[\r\n\t]/);
		assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width} columns: ${line}`);
	}
}
