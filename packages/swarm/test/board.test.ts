import assert from "node:assert/strict";
import test from "node:test";
import { Board, bulletin, coordinator, general, preview } from "../src/board.ts";

test("one-line notices are redacted; exact report retrieval neither substitutes nor leaks adjacent messages", () => {
	const board = new Board();
	const report = board.append("test", general, "OK\npassword=fake_value\n\x1b[31m" + "长".repeat(900) + "\nEND", [], "report");
	board.append("other", general, "unrelated", [], "failure");
	const notice = bulletin(report);
	assert.match(notice, /read_board id=1 .*OK/);
	assert.doesNotMatch(notice, /[\n\x1b]|fake_value|END/);
	assert.ok(preview(report).length <= 96);
	assert.deepEqual(board.read(coordinator, { id: 1 }).messages, [report]);
	assert.match(report.message, /END$/);
	assert.throws(() => board.read(coordinator, { id: 1, since: 0 }), /alone/);
	for (let i = 0; i < 500; ++i) board.append("test", general, "new", [], "report");
	assert.throws(() => board.read(coordinator, { id: 1 }), /retained/);
});

test("mentions and explicit targets resolve once; addresses and package paths are not requests", () => {
	const board = new Board();
	const known = (name: string) => ["dev", "qa", "ops", "lead"].includes(name);
	const message = "hi@qa.com @ops/tools (@Dev), @DEV @dev-1 @lead @missing";
	const { entry, unknown } = board.post("lead", { message, targets: ["@dev"] }, known);
	assert.deepEqual(entry.targets, ["dev"]);
	assert.deepEqual(unknown, ["dev-1", "missing"]);
	assert.equal(board.post("lead", { message }, known).duplicate, true);
	assert.equal(board.latest, 1);
	assert.throws(() => board.post("lead", { message, targets: ["foo"] }, known), /Unknown target/);
	assert.equal(board.latest, 1);
});

test("subscriptions filter rather than restrict public channels, including after archive", () => {
	const board = new Board();
	board.manage(coordinator, { action: "channel", op: "create", channel: "#build", topic: "Packaging" });
	board.post("dev", { message: "tests" }, () => true);
	board.post("dev", { message: "@qa artifacts ready", channel: "build" }, () => true);
	assert.deepEqual(board.read("qa", { subscribed: true }).messages, []);
	assert.deepEqual(board.read("qa", { mentions: "qa" }).messages.map(e => e.id), [2]);
	board.manage("qa", { action: "channel", op: "subscribe", channel: "build" });
	assert.deepEqual(board.read("qa", { subscribed: true }).messages.map(e => e.id), [2]);
	board.manage(coordinator, { action: "channel", op: "archive", channel: "build", summary: "sent @qa" });
	assert.deepEqual(board.subscriptions("qa"), []);
	assert.deepEqual(board.read("qa", { channel: "build" }).messages.map(e => e.kind), ["post", "summary"]);
	assert.deepEqual(board.history.at(-1)?.targets, []);
	assert.throws(() => board.post("qa", { channel: "build", message: "late" }, () => true), /archived/);
	assert.throws(() => board.manage(coordinator, { action: "channel", op: "archive", channel: "general" }), /stays open/);
});

test("bounded board reports evictions and pages forwards from an exclusive global ID", () => {
	const board = new Board();
	for (let i = 0; i < 510; i++) board.append(i % 2 ? "a" : "b", general, `m${i}`, [], "report");
	const page = board.read("a", { since: 0, author: "a", limit: 3 });
	assert.deepEqual(page.messages.map(e => e.id), [12, 14, 16]);
	assert.equal(page.oldest, 11);
	assert.ok(page.historyLost && page.more);
	assert.equal(board.read("a", { since: page.nextSince, limit: 1 }).messages[0]?.id, 17);
	assert.deepEqual(board.read("a", { limit: 2 }).messages.map(e => e.id), [509, 510]);
	for (let i = 0; i < 10; i++) board.append("a", general, "字".repeat(4000), [], "report");
	const recent = board.read("a", {});
	assert.deepEqual(recent.messages.map(e => e.id), [519, 520]);
	assert.ok(Buffer.byteLength(JSON.stringify(recent)) < 32_000);
});
