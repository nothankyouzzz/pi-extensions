import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { footerStatuses, statusPublisher } from "../dist/index.js";
import { readPreferencesFile, writePreferencesFile } from "../dist/preferences.js";
import { statusline } from "../dist/statusline.js";

test("statusline entries coexist with the provider slots and ordinary notices", () => {
	const map = new Map([["indexer", "Working"]]);
	const ctx = { ui: { setStatus(key: string, value: string | undefined) {
		if (value === undefined) map.delete(key);
		else map.set(key, value);
	} } };
	statusPublisher("speed")(ctx, "one", "fast");
	statusPublisher("usage")(ctx, "two", "stale");
	statusline.publish(ctx, "git-changes", "+10");
	const { speed, usage, other } = footerStatuses(map, "one");
	assert.equal(speed, "fast");
	assert.equal(usage, undefined);
	const { components, notices } = statusline.read(other);
	assert.deepEqual([...components], [["git-changes", "+10"]]);
	assert.deepEqual(notices, [["indexer", "Working"]]);
	assert.throws(() => statusline.publish(ctx, "a:b", "bad"));
	statusline.publish(ctx, "git-changes");
	assert.deepEqual([...map.keys()], ["indexer", "provider.speed:one", "provider.usage:two"]);
});

test("preferences distinguish malformed input from absence and replace one private document", t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-prefs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "prefs.json");
	assert.equal(readPreferencesFile(path), undefined);
	writePreferencesFile(path, { enabled: false });
	writePreferencesFile(path, { id: 2 });
	assert.throws(() => writePreferencesFile(path, 1n));
	assert.deepEqual(readPreferencesFile(path), { id: 2 });
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
	writeFileSync(path, "{");
	assert.throws(() => readPreferencesFile(path), SyntaxError);
	assert.throws(() => writePreferencesFile(dir, {}));
	assert.deepEqual(readdirSync(dir), ["prefs.json"]);
});
