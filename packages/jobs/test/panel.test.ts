import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, type Component, type TUI } from "@earendil-works/pi-tui";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { createHarness, commandContext, processAlive, sleep, tempDir, waitUntil } from "./helpers.ts";
import { JobManager, type JobSummary } from "../src/manager.ts";
import { createJobsPanel } from "../src/panel.ts";

const enter = "\r", esc = "\x1b", down = "\x1b[B", up = "\x1b[A", endKey = "\x1b[F", homeKey = "\x1b[H";

async function settled(manager: JobManager, id: string): Promise<JobSummary> {
	await waitUntil(() => manager.get(id)?.status !== "running", `job ${id} to settle`);
	return manager.get(id)!;
}

function directPanel(t: TestContext) {
	const manager = new JobManager();
	const dir = tempDir(t);
	t.after(() => manager.reset("shutdown"));
	const controls = {
		theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		height: 12,
		redraws: 0,
		closed: 0,
		redraw() { controls.redraws++; },
		close() { controls.closed++; },
	};
	return { manager, dir, controls };
}

test("list and live log panels fit every width, select, scroll, confirm stop and close", async t => {
	const { manager, dir, controls } = directPanel(t);
	const done = manager.start("printf 'alpha\\nbeta\\n'", dir);
	await settled(manager, done.id);
	const running = manager.start("sleep 30", dir);
	await sleep(25);

	const panel = createJobsPanel(manager, {}, {
		theme, keys: controls.keys,
		height: () => controls.height,
		redraw: () => controls.redraw(),
		close: () => controls.close(),
	});
	t.after(() => panel.dispose());

	const draw = (width = 90, height = 12) => {
		controls.height = height;
		const lines = panel.render(width);
		assertFits(lines, width, height);
		return lines.join("\n");
	};

	let screen = draw(90, 12);
	assert.match(screen, /Jobs · 1 running · 2 tracked/);
	assert.match(screen, new RegExp(`${done.id}`));
	assert.match(screen, new RegExp(`${running.id}`));
	assert.match(screen, /alpha/);
	assert.match(screen, /sleep 30/);

	for (const width of [90, 60, 40, 24, 16, 8, 3, 1]) {
		for (const height of [12, 8, 5, 4, 2, 1]) draw(width, height);
	}

	// Select the running job, open its live log, request stop, decline, then confirm.
	panel.handleInput!(down);
	screen = draw(80, 12);
	const selectedRow = screen.split("\n").find(line => line.includes("›"));
	assert.ok(selectedRow?.includes(running.id));
	panel.handleInput!(enter);
	screen = draw(80, 12);
	assert.match(screen, new RegExp(`Job ${running.id} · running`));
	assert.match(screen, /command sleep 30/);
	assert.match(screen, /\(no output yet\)/);
	assert.match(screen, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.doesNotMatch(screen, /\x1b\[/);

	panel.handleInput!("s");
	screen = draw(80, 12);
	assert.match(screen, new RegExp(`Stop job ${running.id}\\? y stop · n cancel`));
	assert.equal(manager.get(running.id)!.status, "running");
	panel.handleInput!("n");
	screen = draw(80, 12);
	assert.match(screen, /Stop cancelled/);
	assert.equal(manager.get(running.id)!.status, "running");

	panel.handleInput!("s");
	panel.handleInput!("y");
	screen = draw(80, 12);
	assert.match(screen, new RegExp(`Stopping job ${running.id}`));
	await waitUntil(() => manager.get(running.id)?.status !== "running", "panel stop");
	assert.equal(manager.get(running.id)!.status, "stopped");
	await waitUntil(() => !processAlive(running.pid!), "panel stopped process");
	screen = draw(80, 12);
	assert.match(screen, new RegExp(`Job ${running.id} · stopped`));
	assert.match(screen, /\(no output\)/);

	panel.handleInput!(esc);
	screen = draw(80, 12);
	assert.match(screen, /Jobs ·/);
	panel.handleInput!(esc);
	assert.equal(controls.closed, 1);
	assert.deepEqual(panel.render(80), []);
});

test("log view follows output, supports scrolling and the live timer redraws", async t => {
	const { manager, dir, controls } = directPanel(t);
	const job = manager.start("node -e \"for (let i = 1; i <= 80; i++) console.log('line ' + i)\"", dir);
	await settled(manager, job.id);
	// A short pause lets the panel timer observe the running job.
	const running = manager.start("sleep 30", dir);

	const panel = createJobsPanel(manager, { view: "log", id: job.id }, {
		theme, keys: controls.keys,
		height: () => 10,
		redraw: () => controls.redraw(),
		close: () => controls.close(),
	});
	t.after(() => panel.dispose());

	const draw = (width = 70) => {
		const lines = panel.render(width);
		assertFits(lines, width, 10);
		return lines.join("\n");
	};

	let screen = draw();
	assert.match(screen, new RegExp(`Job ${job.id} · done`));
	assert.match(screen, /line 80/);
	assert.match(screen, /live/);
	panel.handleInput!(up);
	screen = draw();
	assert.doesNotMatch(screen, /live/);
	assert.doesNotMatch(screen.split("\n").at(-3) ?? "", /line 80/);
	panel.handleInput!(homeKey);
	screen = draw();
	assert.match(screen, /line 1/);
	panel.handleInput!(endKey);
	screen = draw();
	assert.match(screen, /line 80/);
	assert.match(screen, /live/);

	// The component timer redraws while a job is running.
	const before = controls.redraws;
	await waitUntil(() => controls.redraws > before, "panel timer redraw", 1_500);

	// log view stop confirmation uses the job in the log
	panel.handleInput!(esc);
	assert.match(draw(), /Jobs ·/);
	await manager.stop(running.id, "user");
});

test("/jobs opens the panel and /jobs <id> starts in its live log view", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const toolCtx = h.context(dir);
	toolCtx.setConfirm(() => true);
	const started = await h.tool("monitor_start").execute("c1", { command: "printf 'panel-output\\n'" }, undefined, undefined, toolCtx.ctx);
	const id = started.details!.job!.id;
	await h.tool("monitor_read").execute("c2", { id, wait_ms: 2_000 }, undefined, undefined, toolCtx.ctx);

	const commands = h.command("jobs");
	const panelCtx = h.context(dir);
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	let component: Component & { dispose(): void } | undefined;
	let closed = false;
	let redraws = 0;
	(panelCtx.ctx.ui as any).custom = (factory: any, options: { overlay?: boolean }) => {
		assert.equal(options.overlay, true);
		return new Promise<void>(resolve => {
			const tui = { terminal: { rows: 24 }, requestRender() { redraws++; } } as unknown as TUI;
			component = factory(tui, theme, keys, () => {
				closed = true;
				resolve();
			});
		});
	};

	const emptyPromise = commands.handler("", commandContext(panelCtx.ctx));
	await Promise.resolve();
	let lines = component!.render(80);
	assertFits(lines, 80, 24);
	assert.match(lines.join("\n"), /Jobs · 0 running · 1 tracked/);
	assert.match(lines.join("\n"), new RegExp(`${id} done`));
	component!.handleInput!(esc);
	await emptyPromise;
	assert.equal(closed, true);
	component!.dispose();

	closed = false;
	const logPromise = commands.handler(id, commandContext(panelCtx.ctx));
	await Promise.resolve();
	lines = component!.render(90);
	assertFits(lines, 90, 24);
	assert.match(lines.join("\n"), new RegExp(`Job ${id} · done`));
	assert.match(lines.join("\n"), /panel-output/);
	component!.handleInput!(esc); // back to the job list
	lines = component!.render(90);
	assert.match(lines.join("\n"), /Jobs · 0 running · 1 tracked/);
	component!.handleInput!(esc);
	await logPromise;
	assert.equal(closed, true);
	component!.dispose();
});
