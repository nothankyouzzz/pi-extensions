import assert from "node:assert/strict";
import { test } from "node:test";
import { OutputBuffer, sanitizeBlock, sanitizeLine } from "../src/output.ts";

test("sanitize removes terminal controls, bidi overrides and newlines per line", () => {
	assert.equal(sanitizeLine("\x1b[31mred\x1b[0m \x1b]0;title\x07done"), "red done");
	assert.equal(sanitizeLine("a\tb\rc\x07d\u202eevil"), "a b c d evil");
	assert.equal(sanitizeLine("secret\nnext"), "secret next");
	assert.equal(sanitizeBlock("line one\nline two\x1b[2J"), "line one\nline two");
	assert.equal(sanitizeBlock("a\rb\u0000c"), "a b c");
});

test("buffer keeps newlines, handles partial chunks and flushes a final line", () => {
	const buffer = new OutputBuffer({ maxBytes: 1024, maxLines: 20, maxLineLength: 100 });
	buffer.append("hello");
	assert.deepEqual(buffer.snapshot().lines, ["hello"]);
	buffer.append(" world\nsecond");
	assert.deepEqual(buffer.snapshot().lines, ["hello world", "second"]);
	buffer.append("\nthird\n");
	buffer.end();
	const snapshot = buffer.snapshot();
	assert.deepEqual(snapshot.lines, ["hello world", "second", "third"]);
	assert.equal(snapshot.truncated, false);
	assert.equal(snapshot.omittedLines, 0);
});

test("buffer replaces a carriage-return line without keeping a raw carriage return", () => {
	const buffer = new OutputBuffer();
	buffer.append("\x1b[32m50%\r\x1b[32m100%\x1b[0m\n");
	assert.deepEqual(buffer.snapshot().lines, ["50% 100%"]);
});

test("old lines are dropped within fixed line and byte budgets", () => {
	const buffer = new OutputBuffer({ maxBytes: 120, maxLines: 5, maxLineLength: 100 });
	for (let i = 0; i < 100; i++) buffer.append(`line ${i} ${"x".repeat(20)}\n`);
	buffer.end();
	const snapshot = buffer.snapshot();
	assert.ok(snapshot.lines.length <= 5);
	assert.ok(snapshot.lines.length > 0);
	assert.ok(snapshot.omittedLines > 90);
	assert.equal(snapshot.truncated, true);
	assert.ok(Buffer.byteLength(snapshot.lines.join("\n"), "utf8") <= 120);
	assert.equal(snapshot.lines.at(-1), `line 99 ${"x".repeat(20)}`);
});

test("overlong single lines are capped and the remainder is discarded until newline", () => {
	const buffer = new OutputBuffer({ maxBytes: 1024, maxLines: 20, maxLineLength: 32 });
	buffer.append("a".repeat(80));
	assert.deepEqual(buffer.snapshot().lines, ["a".repeat(32) + "…"]);
	buffer.append("ignored rest\nnext line\n");
	buffer.end();
	const snapshot = buffer.snapshot();
	assert.deepEqual(snapshot.lines, ["a".repeat(32) + "…", "next line"]);
	assert.equal(snapshot.truncated, true);
});

test("empty lines and empty chunks are safe", () => {
	const buffer = new OutputBuffer();
	buffer.append("");
	buffer.append("\n\n");
	buffer.append("\n");
	buffer.end();
	assert.deepEqual(buffer.snapshot().lines, ["", "", ""]);
});

test("invalid limits are rejected", () => {
	assert.throws(() => new OutputBuffer({ maxBytes: 1 }), RangeError);
	assert.throws(() => new OutputBuffer({ maxLines: 0 }), RangeError);
	assert.throws(() => new OutputBuffer({ maxLineLength: 2 }), RangeError);
});
