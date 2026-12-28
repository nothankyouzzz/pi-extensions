import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { coordinator } from "../src/board.ts";
import { dashboard, show } from "../src/panel.ts";
import { theme } from "../../../test-utils/tui.ts";
import { fixture } from "./fixture.ts";

test("kill all keeps the board; close drops the old team, including its summaries and dedupe cache", async () => {
	const { swarm, add, settle, pendingReports } = fixture();
	const blank = swarm.status();
	await swarm.manage({ action: "title", title: "First team" });
	for (const channel of ["build", "old"]) {
		await swarm.manage({ action: "channel", op: "create", channel });
	}
	await swarm.manage({ action: "channel", op: "archive", channel: "old", summary: "Archived" });
	await swarm.manage({ action: "channel", op: "unsubscribe", channel: "general" });
	await add("reader");
	settle("reader", "First report");
	await swarm.post(coordinator, { message: "Same note" });
	await assert.rejects(swarm.manage({ action: "close", name: "reader" }), /whole team/);
	assert.equal(swarm.status().workers.length, 1);
	await swarm.manage({ action: "kill", all: true });
	assert.equal(swarm.status().workers.length, 0);
	assert.equal(swarm.board.history.length, 3);
	assert.equal(pendingReports.length, 1);
	assert.equal(swarm.board.list().length, 3);

	const result = await swarm.manage({ action: "close", summary: "  Saved in the receipt  " });
	assert.deepEqual(result, { stopped: [], warnings: [], summary: "Saved in the receipt" });
	assert.deepEqual(swarm.status(), blank);
	assert.deepEqual(swarm.board.history, []);
	assert.equal(pendingReports.length, 0);
	assert.deepEqual(swarm.board.subscriptions(coordinator), ["general"]);
	assert.throws(() => swarm.board.active("old"), /Unknown/);
	await swarm.manage({ action: "channel", op: "create", channel: "build" });
	const first = await swarm.post(coordinator, { message: "Same note" });
	assert.equal(first.id, 1);
	assert.equal(first.duplicate, false);
	await add("reader");
	assert.equal(swarm.status("reader").workers[0].result, undefined);
});

test("close ends channel and worker waits without leaking results, blocks late posts and waits for cleanup", async () => {
	const { swarm, add, request, hooks, killed, released } = fixture();
	await add("reader");
	await swarm.manage({ action: "channel", op: "create", channel: "build" });
	const channel = swarm.wait({ channel: "build", timeout_ms: 100 });
	const worker = swarm.wait({ name: "reader", timeout_ms: 100 });
	let finish!: (warning: string) => void;
	const pending = new Promise<string>(resolve => { finish = resolve; });
	hooks.release = () => pending;
	const closing = swarm.manage({ action: "close" });
	const again = swarm.manage({ action: "close" });
	try {
		assert.deepEqual(await worker, { reason: "closed", workers: [] });
		assert.deepEqual(await channel, { reason: "closed", ...swarm.board.read(coordinator, {}) });
		await assert.rejects(request("reader", "post_message", { message: "late" }), /active worker/);
		await assert.rejects(swarm.post(coordinator, { message: "late" }), /closing/);
		await assert.rejects(add("reader"), /closing/);
	} finally { finish("retained dirty worktree"); }
	const receipt = await closing;
	assert.deepEqual(receipt, { stopped: ["reader"], warnings: ["retained dirty worktree"] });
	assert.deepEqual(await again, receipt);
	assert.deepEqual(killed, ["reader"]);
	assert.deepEqual(released, ["reader"]);
	assert.equal(swarm.board.latest, 0);
	await add("reader");
	assert.equal(swarm.status().workers.length, 1);
});

test("a late confirmation cannot close a new team", async () => {
	const { swarm, add } = fixture();
	await add("reader");
	const ctx = {
		mode: "tui",
		ui: {
			async confirm() {
				await swarm.manage({ action: "close" });
				await add("reader");
				await swarm.post(coordinator, { message: "New team" });
				return true;
			},
		},
	} as unknown as ExtensionCommandContext;
	await show(swarm, ctx, "close");
	assert.equal(swarm.status().workers.length, 1);
	assert.equal(swarm.board.history[0].message, "New team");
});

test("closing from an empty roster or a board prompts; declining leaves everything intact", async () => {
	const { swarm } = fixture();
	await swarm.post(coordinator, { message: "Keep until confirmed" });
	let confirm = false;
	let confirmations = 0;
	const ctx = {
		mode: "tui",
		ui: {
			async confirm(title: string, text: string) {
				confirmations++;
				assert.match(title, /close/i);
				assert.match(text, /board/i);
				assert.match(text, /channels/i);
				return confirm;
			},
		},
	} as unknown as ExtensionCommandContext;
	for (const tab of [0, 1, 2]) {
		let action: unknown;
		const panel = dashboard({ swarm, theme, keys: { matches: () => false }, height: () => 20,
			redraw() {}, done: result => { action = result; } }, tab);
		panel.render(96);
		panel.handleInput("c");
		assert.deepEqual(action, { type: "close" });
		panel.dispose();
	}
	await show(swarm, ctx, "close");
	assert.equal(swarm.board.latest, 1);
	confirm = true;
	await show(swarm, ctx, "close");
	assert.equal(confirmations, 2);
	assert.equal(swarm.board.latest, 0);
});
