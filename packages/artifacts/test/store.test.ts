import assert from "node:assert/strict";
import { test } from "node:test";
import { ArtifactStore } from "../src/store.ts";

test("captures are bounded, sanitized, paged, and scoped to their generation", () => {
	const store = new ArtifactStore();
	const small = store.begin("job_status", "small");
	small.append("hello");
	assert.equal(small.finish(), undefined);
	const sink = store.begin("job_status", "j1");
	sink.append("\x1b[31mred\x1b[0m\r\n" + "test".repeat(900000));
	const ref = sink.finish()!;
	assert.ok(ref.bytes <= 2 * 1024 * 1024 && ref.truncated);
	assert.equal(store.read(ref.id, 0, 4).text, "red\n");
	const first = store.search(ref.id, "test", 0, 2);
	assert.equal(first.hits.length, 2);
	assert.equal(store.search(ref.id, "test", first.nextOffset, 1).hits[0].offset, 12);
	for (let i = 0; i < 21; i++) {
		const next = store.begin("job_status", String(i));
		next.append("data".repeat(1000));
		next.finish();
	}
	assert.equal(store.list().length, 20);
	assert.throws(() => store.read(ref.id), /unavailable/);
	const late = store.begin("job_status", "late");
	late.append("text".repeat(1024));
	store.reset();
	assert.equal(late.finish(), undefined);
	assert.equal(store.list().length, 0);
});
