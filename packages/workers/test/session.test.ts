import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionForker } from "../dist/session.js";

test("the two hosts can capture the same source independently; grants and context stay scoped", async t => {
	const dir = await mkdtemp(join(tmpdir(), "worker-sessions-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "custom.jsonl");
	const original = [
		{ type: "session", id: "source", cwd: dir, version: 3 },
		{ type: "message", id: "reply", parentId: null, message: { role: "assistant", provider: "local", model: "one", thinkingLevel: "off" } },
	].map(e => JSON.stringify(e) + "\n").join("");
	await writeFile(file, original);
	const dialogs: string[] = [];
	let trusted = true;
	const ctx = {
		cwd: dir, hasUI: true, isProjectTrusted: () => trusted, scopedModels: [],
		sessionManager: { getSessionId: () => "caller" },
		modelRegistry: { getAvailable: () => [{ provider: "local", id: "one", reasoning: false }] },
		ui: { confirm: async (_: string, message: string) => { dialogs.push(message); return true; } },
	} as unknown as ExtensionContext;
	const grants = new Set(["invoke_subagent", "swarm", "read", "task_list", "task_write"]);
	const capture = sessionForker(ctx, dir, () => grants);
	const args = { session: file, label: "reader", tools: ["read"] };
	const signal = new AbortController().signal;
	const sub = await capture({ ...args, kind: "subagent" }, signal);
	const swarm = await capture({ ...args, kind: "swarm", sharedTasks: ["Check API"], speed: "fast" }, signal);
	assert.notEqual(sub.copy.path, swarm.copy.path);
	assert.notEqual(sub.copy.id, swarm.copy.id);
	assert.doesNotMatch(dialogs[0], /public to the team/);
	assert.match(dialogs[1], /Shared tasks: Check API/);
	assert.match(dialogs[1], /Speed: fast .*cost more/);
	assert.match(dialogs[1], /public to the team/);
	for (const copy of [sub, swarm]) {
		copy.check();
		const [head, ...rows] = (await readFile(copy.copy.path, "utf8")).split("\n");
		assert.equal(JSON.parse(head).id, copy.copy.id);
		assert.equal(JSON.parse(head).parentSession, file);
		assert.equal(rows.join("\n"), original.slice(original.indexOf("\n") + 1));
		assert.equal(copy.sourceId, "source");
	}
	grants.delete("task_write");
	assert.throws(swarm.check, /tools changed/);
	sub.check();
	trusted = false;
	assert.throws(sub.check, /trust/);
	await Promise.all([sub.remove(), swarm.remove()]);
	assert.deepEqual(await readdir(sub.sessionDir), []);
	assert.equal(await readFile(file, "utf8"), original);
});

test("stream a 159,711,471-byte session and preserve every tree byte without retaining message bodies", async t => {
	const dir = await mkdtemp(join(tmpdir(), "worker-large-session-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "large.jsonl");
	const size = 159_711_471;
	const hash = createHash("sha256");
	async function* rows() {
		const head = JSON.stringify({ type: "session", id: "astra", cwd: dir, version: 3 }) + "\n";
		const tail = JSON.stringify({ type: "message", id: "reply", parentId: "0", message: {
			role: "assistant", provider: "local", model: "astra", thinkingLevel: "high",
		} }) + "\n";
		let remaining = size - Buffer.byteLength(head + tail);
		yield head;
		for (let i = 0; remaining; i++) {
			const prefix = `{"type":"custom","id":"${i}","parentId":null,"customType":"fixture","data":"📝`;
			const suffix = '"}\n';
			const length = remaining > 512 * 1024 ? 300_000 : remaining;
			const row = prefix + "x".repeat(length - Buffer.byteLength(prefix + suffix)) + suffix;
			remaining -= length;
			hash.update(row);
			yield row;
		}
		hash.update(tail);
		yield tail;
	}
	await writeFile(file, rows());
	const ctx = {
		cwd: dir, hasUI: true, isProjectTrusted: () => true, scopedModels: [],
		sessionManager: { getSessionId: () => "caller" },
		modelRegistry: { getAvailable: () => [{ provider: "local", id: "astra", reasoning: true }] },
		ui: { confirm: async () => { assert.deepEqual(await readdir(dir), ["large.jsonl"]); return true; } },
	} as unknown as ExtensionContext;
	const capture = sessionForker(ctx, dir, () => new Set(["swarm", "read"]));
	const saved = await capture({ kind: "swarm", session: file, label: "@astra", tools: ["read"] }, new AbortController().signal);
	try {
		saved.check();
		assert.equal(saved.model, "local/astra");
		assert.equal(saved.thinking, "high");
		assert.equal((await stat(file)).size, size);
		const actual = createHash("sha256");
		let first = true;
		for await (const chunk of createReadStream(saved.copy.path)) {
			actual.update(first ? chunk.subarray(chunk.indexOf(10) + 1) : chunk);
			first = false;
		}
		assert.equal(actual.digest("hex"), hash.digest("hex"));
	} finally { await saved.remove(); }
});
