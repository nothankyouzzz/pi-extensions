import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";
import { theme } from "../../../test-utils/tui.ts";
import { History } from "../src/history.ts";
import { legacy, message, saved } from "./fixtures.ts";

test("reload handoff is consumed once across module copies and never shared by managers", async () => {
	const manager = SessionManager.inMemory();
	const entry = manager.appendMessage(message);
	const original = new History();
	original.remember(entry, legacy);
	original.prepareReload(manager);
	original.clear();

	// Do not rely on a singleton module surviving Pi's extension reload.
	const { History: Reloaded } = await import(new URL("../src/history.ts?reloaded", import.meta.url).href);
	const next = new Reloaded();
	const other = SessionManager.inMemory();
	next.resumeReload(other);
	next.restore(manager.getBranch());
	assert.equal(next.turns.length, 0);
	next.resumeReload(manager);
	next.restore(manager.getBranch());
	assert.deepEqual(next.turns, [legacy]);
	const later = new History();
	later.resumeReload(manager);
	later.restore(manager.getBranch());
	assert.equal(later.turns.length, 0);
});

test("a warm Pi with the previous UI-only kit entry can restore, stream and show request details", async t => {
	// Pi can cache a package export's resolved file across /reload, even
	// though it loads the new plugin code. Reproduce that resolution only.
	const hooks = registerHooks({
		resolve(id, context, next) {
			return next(id === "@nothankyouzzz/pi-kit/extension" ? "@nothankyouzzz/pi-kit/ui" : id, context);
		},
	});
	t.after(() => hooks.deregister());
	const { finalStatus, liveStatus } = await import("../src/format.ts");
	const { openDashboard } = await import("../src/dashboard.ts");
	const history = new History();
	history.restore([saved()]);
	assert.equal(finalStatus(history.turns.at(-1)).ttft, "ttft 1.2s");
	assert.equal(liveStatus({ elapsedMs: 120 }).ttft, "prefill 120ms…");
	assert.equal(liveStatus({ elapsedMs: 500, ttftMs: 250, tokens: 10 }).tps, "~10 tok");

	let report!: Component;
	const ctx = {
		ui: {
			custom(factory: (...params: unknown[]) => Component) {
				report = factory({ terminal: { rows: 32 }, requestRender() {} }, theme, getKeybindings(), () => {});
			},
		},
	} as unknown as ExtensionCommandContext;
	await openDashboard(ctx, history, { enabled: true, persist: true }, () => {});
	assert.match(report.render(114).join("\n"), /First token +1\.2s/);
	report.handleInput!("d");
	assert.match(report.render(114).join("\n"), /Cost \$0\.3000/);
});
