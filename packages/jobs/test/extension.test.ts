import assert from "node:assert/strict";
import { test } from "node:test";
import { assertFits, theme } from "../../../test-utils/tui.ts";
import { commandContext, createHarness, processAlive, sleep, tempDir, waitUntil } from "./helpers.ts";

function text(result: { content: readonly { type: string; text?: string }[] }): string {
	const first = result.content[0];
	return first && typeof first.text === "string" ? first.text : "";
}

test("worker processes get no tools, commands or handlers", t => {
	const h = createHarness(t, { worker: true });
	assert.equal(h.tools.size, 0);
	assert.equal(h.commands.size, 0);
	assert.equal(h.handlers.size, 0);
	assert.equal(h.activity.length, 0);
});

test("an approval for a different working directory cannot launch a job", async t => {
	const h = createHarness(t);
	t.after(() => { h.emit("session_shutdown"); });
	const original = tempDir(t), replacement = tempDir(t);
	const ui = h.context(original);
	const ctx = commandContext(ui.ctx);
	ui.setConfirm(() => { Object.assign(ctx, { cwd: replacement }); return true; });
	await h.command("jobs").handler("start printf test", ctx);
	assert.equal(h.activity.length, 0);
	ui.setConfirm(() => { Object.assign(ui.ctx, { cwd: replacement }); return true; });
	const result = await h.tool("monitor_start").execute("x", { command: "printf test" }, undefined, undefined, ui.ctx);
	assert.equal(result.details?.reason, "cancelled");
	assert.equal(h.activity.length, 0);
});

test("monitor_start requires a trusted live TUI and confirms the exact command and cwd", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const start = h.tool("monitor_start");
	const list = h.tool("monitor_list");

	const outside = h.context(dir, { mode: "print", hasUI: false });
	await assert.rejects(() => start.execute("c1", { command: "printf hi" }, undefined, undefined, outside.ctx), /interactive Pi TUI/);
	assert.equal(outside.confirms.length, 0);

	const rpc = h.context(dir, { mode: "rpc", hasUI: true });
	await assert.rejects(() => start.execute("c2", { command: "printf hi" }, undefined, undefined, rpc.ctx), /interactive Pi TUI/);
	assert.equal(rpc.confirms.length, 0);

	const untrusted = h.context(dir, { isProjectTrusted: () => false });
	await assert.rejects(() => start.execute("c3", { command: "printf hi" }, undefined, undefined, untrusted.ctx), /Trust this project/);
	assert.equal(untrusted.confirms.length, 0);

	const aborted = new AbortController();
	aborted.abort();
	const cancelled = h.context(dir);
	const cancelResult = await start.execute("c4", { command: "printf hi" }, aborted.signal, undefined, cancelled.ctx);
	assert.deepEqual(cancelResult.details, { started: false, reason: "cancelled" });
	assert.equal(cancelled.confirms.length, 0);

	await assert.rejects(() => start.execute("c5", { command: "" }, undefined, undefined, cancelled.ctx), /monitor_start/);
	await assert.rejects(() => start.execute("c6", { command: "x".repeat(4_097) }, undefined, undefined, cancelled.ctx), /monitor_start/);

	const denied = h.context(dir);
	denied.setConfirm(() => false);
	const command = "printf 'hello\\nTOP_SECRET_OUTPUT\\n'";
	const deniedResult = await start.execute("c7", { command }, undefined, undefined, denied.ctx);
	assert.deepEqual(deniedResult.details, { started: false, reason: "declined" });
	assert.equal(denied.confirms.length, 1);
	assert.equal(denied.confirms[0].title, "Start background job?");
	assert.ok(denied.confirms[0].message.includes(command), "confirmation shows the exact command");
	assert.ok(denied.confirms[0].message.includes(dir), "confirmation shows the exact cwd");
	assert.equal(h.activity.length, 0);
	const empty = await list.execute("c8", {}, undefined, undefined, denied.ctx);
	assert.match(text(empty), /No background jobs/);

	const live = h.context(dir);
	const started = await start.execute("c9", { command }, undefined, undefined, live.ctx);
	const details = started.details!;
	assert.equal(details.started, true);
	const id = details.job!.id;
	assert.equal(details.job!.cwd, dir);
	assert.equal(live.confirms.length, 1);
	assert.equal(live.confirms[0].title, "Start background job?");
	assert.ok(live.confirms[0].message.includes(command));
	assert.ok(live.confirms[0].message.includes(dir));
	assert.match(text(started), new RegExp(`Started background job ${id}`));
	assert.deepEqual(h.activity.map(event => [event.source, event.id, event.state]), [["jobs", id, "running"]]);

	const read = await h.tool("monitor_read").execute("c10", { id, wait_ms: 2_000 }, undefined, undefined, live.ctx);
	assert.equal(read.details!.job.status, "done");
	assert.equal(read.details!.job.exitCode, 0);
	const readText = text(read);
	assert.match(readText, /hello\nTOP_SECRET_OUTPUT/);
	assert.match(readText, new RegExp(id));

	const listed = await list.execute("c11", {}, undefined, undefined, live.ctx);
	assert.equal(listed.details!.jobs.length, 1);
	assert.equal(listed.details!.jobs[0].status, "done");
	assert.match(text(listed), new RegExp(id));

	assert.equal(h.messages.length, 0, "job completion never messages or wakes the model");
	const activityText = JSON.stringify(h.activity);
	assert.doesNotMatch(activityText, /TOP_SECRET_OUTPUT|printf|hello|SECRET/);
	assert.doesNotMatch(activityText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	const doneEvent = h.activity.at(-1)!;
	assert.equal(doneEvent.state, "done");
	assert.match(doneEvent.label, /^Background job /);
});

test("monitor_read waits, clips output, cancels waits without killing and rejects bad input", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	const start = h.tool("monitor_start");
	const read = h.tool("monitor_read");

	const long = await start.execute("c1", { command: "sleep 30" }, undefined, undefined, ctx.ctx);
	const longId = long.details!.job!.id;
	const timed = await read.execute("c2", { id: longId, wait_ms: 60 }, undefined, undefined, ctx.ctx);
	assert.equal(timed.details!.job.status, "running");
	assert.match(text(timed), /Still running after 60ms/);

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	const begun = Date.now();
	const interrupted = await read.execute("c3", { id: longId, wait_ms: 1_000 }, controller.signal, undefined, ctx.ctx);
	assert.ok(Date.now() - begun < 500, "abort ended the wait early");
	assert.equal(interrupted.details!.job.status, "running");
	assert.match(text(interrupted), /Wait cancelled; the job is still running/);
	assert.equal((await h.tool("monitor_list").execute("c6", {}, undefined, undefined, ctx.ctx)).details!.jobs[0].status, "running");

	const short = await start.execute("c7", { command: "printf '1\\n2\\n3\\n4\\n5\\n'" }, undefined, undefined, ctx.ctx);
	const shortId = short.details!.job!.id;
	const clipped = await read.execute("c8", { id: shortId, wait_ms: 2_000, max_lines: 2 }, undefined, undefined, ctx.ctx);
	assert.equal(clipped.details!.job.status, "done");
	assert.equal(clipped.details!.omitted_lines, 3);
	assert.equal(clipped.details!.truncated, true);
	assert.match(text(clipped), /\[3 earlier lines omitted\]\n4\n5$/);

	await assert.rejects(() => read.execute("c9", { id: "missing" }, undefined, undefined, ctx.ctx), /Unknown job id/);
	await assert.rejects(() => read.execute("c10", { id: longId, max_lines: 0 }, undefined, undefined, ctx.ctx), /monitor_read/);
	await assert.rejects(() => read.execute("c11", { id: longId, wait_ms: 30_001 }, undefined, undefined, ctx.ctx), /monitor_read/);

	ctx.setConfirm(() => true);
	const stopped = await h.tool("monitor_stop").execute("c12", { id: longId }, undefined, undefined, ctx.ctx);
	assert.equal(stopped.details!.stopped, true);
	assert.equal(h.messages.length, 0);
});

test("monitor_stop and /jobs stop require user confirmation, kill the tree and report status", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	const start = h.tool("monitor_start");
	const stop = h.tool("monitor_stop");
	const jobs = h.command("jobs");

	const command = "sleep 30";
	const started = await start.execute("c1", { command }, undefined, undefined, ctx.ctx);
	const id = started.details!.job!.id;
	const pid = started.details!.job!.pid!;
	await sleep(30);
	assert.ok(processAlive(pid));

	ctx.setConfirm(() => false);
	const declined = await stop.execute("c2", { id }, undefined, undefined, ctx.ctx);
	assert.deepEqual({ stopped: declined.details!.stopped, reason: declined.details!.reason }, { stopped: false, reason: "declined" });
	assert.equal(declined.details!.job!.status, "running");
	const stopConfirm = ctx.confirms.at(-1)!;
	assert.equal(stopConfirm.title, `Stop background job ${id}?`);
	assert.ok(stopConfirm.message.includes(command));
	assert.ok(stopConfirm.message.includes(dir));
	assert.equal((await h.tool("monitor_list").execute("c3", {}, undefined, undefined, ctx.ctx)).details!.jobs[0].status, "running");

	ctx.setConfirm(() => true);
	const stopped = await stop.execute("c4", { id }, undefined, undefined, ctx.ctx);
	assert.equal(stopped.details!.stopped, true);
	assert.equal(stopped.details!.job!.status, "stopped");
	assert.match(text(stopped), new RegExp(`Stopped background job ${id}`));
	await waitUntil(() => !processAlive(pid), "stopped process to exit");
	assert.equal(h.activity.at(-1)!.state, "removed");
	assert.doesNotMatch(JSON.stringify(h.activity), /sleep 30/);

	// The slash command confirms too, and declines without stopping.
	const second = await start.execute("c5", { command }, undefined, undefined, ctx.ctx);
	const secondId = second.details!.job!.id;
	const secondPid = second.details!.job!.pid!;
	ctx.setConfirm(() => false);
	await jobs.handler(`stop ${secondId}`, commandContext(ctx.ctx));
	assert.match(ctx.notices.at(-1)!.text, /was not stopped/);
	const afterDecline = await h.tool("monitor_list").execute("c6", {}, undefined, undefined, ctx.ctx);
	assert.equal(afterDecline.details!.jobs.find((job: { id: string }) => job.id === secondId)!.status, "running");

	ctx.setConfirm(() => true);
	await jobs.handler(`stop ${secondId}`, commandContext(ctx.ctx));
	assert.match(ctx.notices.at(-1)!.text, new RegExp(`Stopped background job ${secondId}`));
	await waitUntil(() => !processAlive(secondPid), "second stopped process to exit");
	assert.equal(h.messages.length, 0);
});

test("session tree, reload and shutdown clear jobs and stop processes", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	const start = h.tool("monitor_start");
	const list = h.tool("monitor_list");
	ctx.setConfirm(() => true);

	for (const event of ["session_tree", "session_shutdown"] as const) {
		const started = await start.execute("c", { command: "sleep 30" }, undefined, undefined, ctx.ctx);
		const id = started.details!.job!.id;
		const pid = started.details!.job!.pid!;
		await sleep(20);
		assert.ok(processAlive(pid));
		h.emit(event, {});
		assert.match(text(await list.execute("c", {}, undefined, undefined, ctx.ctx)), /No background jobs/);
		await waitUntil(() => !processAlive(pid), `${event} to kill job`);
		const removed = h.activity.findLast(event => event.id === id && event.state === "removed");
		assert.ok(removed, `removed activity for ${event}`);
		assert.equal(removed.detail, "session ended");
		assert.equal(removed.id, id);
	}

	// session_start also clears anything left over from a finished job.

	const doneJob = await start.execute("c", { command: "true" }, undefined, undefined, ctx.ctx);
	await h.tool("monitor_read").execute("c", { id: doneJob.details!.job!.id, wait_ms: 2_000 }, undefined, undefined, ctx.ctx);
	h.emit("session_start", {});
	assert.match(text(await list.execute("c", {}, undefined, undefined, ctx.ctx)), /No background jobs/);
	assert.ok(h.activity.some(event => event.id === doneJob.details!.job!.id && event.state === "removed" && event.detail === "session ended"));
	assert.equal(h.messages.length, 0);
});

test("/jobs outside the TUI notifies the list, refuses stop and explains usage", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const tui = h.context(dir);
	const rpc = h.context(dir, { mode: "rpc", hasUI: true });
	const jobs = h.command("jobs");
	tui.setConfirm(() => true);
	const started = await h.tool("monitor_start").execute("c1", { command: "printf 'hi\\n'" }, undefined, undefined, tui.ctx);
	const id = started.details!.job!.id;
	await h.tool("monitor_read").execute("c2", { id, wait_ms: 2_000 }, undefined, undefined, tui.ctx);

	await jobs.handler("", commandContext(rpc.ctx));
	assert.match(rpc.notices.at(-1)!.text, new RegExp(`${id} done`));
	assert.match(rpc.notices.at(-1)!.text, /printf 'hi/);

	await jobs.handler(`stop ${id}`, commandContext(rpc.ctx));
	assert.match(rpc.notices.at(-1)!.text, /requires the interactive Pi TUI/);
	assert.equal(rpc.notices.at(-1)!.level, "warning");

	await jobs.handler("nonsense", commandContext(rpc.ctx));
	assert.match(rpc.notices.at(-1)!.text, /Usage: \/jobs/);
	assert.equal(rpc.notices.at(-1)!.level, "warning");

	const confirmsBefore = tui.confirms.length;
	await jobs.handler("stop", commandContext(tui.ctx));
	assert.match(tui.notices.at(-1)!.text, /Usage: \/jobs stop/);
	assert.equal(tui.confirms.length, confirmsBefore);
});

test("tool renderers stay inside narrow terminals and show sanitized summaries", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	ctx.setConfirm(() => true);
	const started = await h.tool("monitor_start").execute("c1", { command: "printf 'render-secret\\n'" }, undefined, undefined, ctx.ctx);
	const id = started.details!.job!.id;
	const read = await h.tool("monitor_read").execute("c2", { id, wait_ms: 2_000 }, undefined, undefined, ctx.ctx);
	const listed = await h.tool("monitor_list").execute("c3", {}, undefined, undefined, ctx.ctx);
	const stopped = await h.tool("monitor_stop").execute("c4", { id }, undefined, undefined, ctx.ctx);

	const cases: [string, unknown, unknown, { expanded: boolean; isPartial: boolean }][] = [
		["monitor_start", { command: "printf '\x1b[31mred\x1b[0m\\n'" }, started, { expanded: false, isPartial: false }],
		["monitor_list", {}, listed, { expanded: false, isPartial: false }],
		["monitor_read", { id, wait_ms: 2_000 }, read, { expanded: true, isPartial: false }],
		["monitor_stop", { id }, stopped, { expanded: false, isPartial: false }],
	];
	for (const [name, args, result, options] of cases) {
		const tool = h.tool(name);
		const call = tool.renderCall!(args as never, theme as never, {} as never);
		const callLines = call.render(20);
		assertFits(callLines, 20);
		assert.equal(call.render(1).join("").includes("\x1b[31m"), false);
		const reply = tool.renderResult!(result as never, options as never, theme as never, {} as never);
		for (const width of [1, 2, 20, 80]) assertFits(reply.render(width), width);
		const rendered = reply.render(80).join("\n");
		assert.doesNotMatch(rendered, /\x1b\[31m/);
	}
});

test("/jobs start requires trust, a live TUI and safe exact commands", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const tui = h.context(dir);
	const rpc = h.context(dir, { mode: "rpc", hasUI: true });
	const untrusted = h.context(dir, { isProjectTrusted: () => false });
	const jobs = h.command("jobs");

	await jobs.handler("start printf hi", commandContext(rpc.ctx));
	assert.match(rpc.notices.at(-1)!.text, /requires the interactive Pi TUI/);
	assert.equal(rpc.confirms.length, 0);

	await jobs.handler("start printf hi", commandContext(untrusted.ctx));
	assert.match(untrusted.notices.at(-1)!.text, /Trust this project/);
	assert.equal(untrusted.confirms.length, 0);

	for (const command of ["printf 'ok'\rwhoami", "printf 'ok'\x1b[2J", "printf 'ok'\u202eevil", "printf\tok", "printf 'ok'\u2028next"]) {
		const before = tui.confirms.length;
		await jobs.handler(`start ${command}`, commandContext(tui.ctx));
		assert.match(tui.notices.at(-1)!.text, /control or bidirectional/i);
		assert.equal(tui.confirms.length, before);
	}
	await jobs.handler("start", commandContext(tui.ctx));
	assert.match(tui.notices.at(-1)!.text, /Usage: \/jobs start/);
	await jobs.handler("start   ", commandContext(tui.ctx));
	assert.match(tui.notices.at(-1)!.text, /Usage: \/jobs start/);

	tui.setConfirm(() => false);
	await jobs.handler("start printf hi", commandContext(tui.ctx));
	assert.match(tui.notices.at(-1)!.text, /declined/);
	let listed = await h.tool("monitor_list").execute("l1", {}, undefined, undefined, tui.ctx);
	assert.equal(listed.details!.jobs.length, 0);

	tui.setConfirm(() => true);
	const command = "  printf 'panel-ok\\n'  ";
	await jobs.handler(`start ${command}`, commandContext(tui.ctx));
	const confirm = tui.confirms.at(-1)!;
	assert.equal(confirm.title, "Start background job?");
	assert.ok(confirm.message.includes(command), "confirmation shows the exact command");
	assert.ok(confirm.message.includes(dir), "confirmation shows the exact cwd");
	assert.match(tui.notices.at(-1)!.text, /Started background job j\d+/);
	listed = await h.tool("monitor_list").execute("l2", {}, undefined, undefined, tui.ctx);
	assert.equal(listed.details!.jobs.length, 1);
	assert.equal(listed.details!.jobs[0].command, command);
	const id = listed.details!.jobs[0].id;
	const read = await h.tool("monitor_read").execute("r1", { id, wait_ms: 2_000 }, undefined, undefined, tui.ctx);
	assert.match(text(read), /panel-ok/);

	const multiline = "printf 'one\\n'\nprintf 'two\\n'";
	await jobs.handler(`start ${multiline}`, commandContext(tui.ctx));
	assert.ok(tui.confirms.at(-1)!.message.includes(multiline));
	listed = await h.tool("monitor_list").execute("l3", {}, undefined, undefined, tui.ctx);
	const multiJob = listed.details!.jobs.find((job: { command: string }) => job.command === multiline);
	assert.ok(multiJob);
	const multiRead = await h.tool("monitor_read").execute("r2", { id: multiJob.id, wait_ms: 2_000 }, undefined, undefined, tui.ctx);
	assert.match(text(multiRead), /one\ntwo/);
});

test("reset during a pending start confirmation never spawns a job", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	const jobs = h.command("jobs");

	let resolveTool!: (value: boolean) => void;
	ctx.setConfirm(() => new Promise<boolean>(resolve => { resolveTool = resolve; }));
	const toolStart = h.tool("monitor_start").execute("c1", { command: "printf unsafe-tool" }, undefined, undefined, ctx.ctx);
	await waitUntil(() => ctx.confirms.length === 1, "tool confirmation");
	h.emit("session_tree", {}, ctx.ctx);
	resolveTool(true);
	const result = await toolStart;
	assert.equal(result.details!.started, false);
	assert.equal(result.details!.reason, "cancelled");
	assert.match(text(result), /session changed/);
	let listed = await h.tool("monitor_list").execute("c2", {}, undefined, undefined, ctx.ctx);
	assert.match(text(listed), /No background jobs/);
	assert.equal(h.activity.length, 0);
	assert.equal(ctx.statusCalls.length, 0);

	let resolveCommand!: (value: boolean) => void;
	ctx.setConfirm(() => new Promise<boolean>(resolve => { resolveCommand = resolve; }));
	const commandStart = jobs.handler("start printf unsafe-human", commandContext(ctx.ctx));
	await waitUntil(() => ctx.confirms.length === 2, "command confirmation");
	h.emit("session_tree", {}, ctx.ctx);
	resolveCommand(true);
	await commandStart;
	assert.match(ctx.notices.at(-1)!.text, /session changed/);
	listed = await h.tool("monitor_list").execute("c3", {}, undefined, undefined, ctx.ctx);
	assert.match(text(listed), /No background jobs/);
	assert.equal(h.activity.length, 0);
	assert.equal(ctx.statusCalls.length, 0);
});

test("statusline jobs follows TUI running-count transitions only and clears on reset/shutdown", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const tui = h.context(dir);
	tui.setConfirm(() => true);
	const start = h.tool("monitor_start");
	const stop = h.tool("monitor_stop");

	const one = await start.execute("s1", { command: "sleep 30" }, undefined, undefined, tui.ctx);
	const two = await start.execute("s2", { command: "sleep 30" }, undefined, undefined, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), "jobs 2");
	assert.deepEqual(tui.statusCalls.map(call => [call.key, call.value]), [
		["statusline:jobs", "jobs 1"],
		["statusline:jobs", "jobs 2"],
	]);

	await h.tool("monitor_list").execute("l1", {}, undefined, undefined, tui.ctx);
	await h.tool("monitor_read").execute("r1", { id: two.details!.job!.id, wait_ms: 0 }, undefined, undefined, tui.ctx);
	assert.equal(tui.statusCalls.length, 2, "list and read do not publish status");

	await stop.execute("s3", { id: two.details!.job!.id }, undefined, undefined, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), "jobs 1");
	assert.deepEqual(tui.statusCalls.map(call => call.value), ["jobs 1", "jobs 2", "jobs 1"]);

	const three = await start.execute("s4", { command: "sleep 30" }, undefined, undefined, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), "jobs 2");
	const beforeReset = tui.statusCalls.length;
	h.emit("session_tree", {}, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), undefined);
	assert.equal(tui.statusCalls.length, beforeReset + 1);
	assert.equal(tui.statusCalls.at(-1)!.value, undefined);
	await waitUntil(() => !processAlive(one.details!.job!.pid!) && !processAlive(three.details!.job!.pid!), "reset processes");
	await sleep(60);
	assert.equal(tui.statusCalls.length, beforeReset + 1, "late process exits do not publish again");
	assert.equal(h.activity.filter(event => event.id === one.details!.job!.id && event.state === "removed").length, 1);

	const next = await start.execute("s5", { command: "sleep 30" }, undefined, undefined, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), "jobs 1");
	const afterNext = tui.statusCalls.length;
	h.emit("session_shutdown", {}, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), undefined);
	assert.equal(tui.statusCalls.length, afterNext + 1);
	await waitUntil(() => !processAlive(next.details!.job!.pid!), "shutdown process");
	await sleep(40);
	assert.equal(tui.statusCalls.length, afterNext + 1);
	assert.equal(h.messages.length, 0);
});

test("statusline jobs is never published for non-TUI sessions or tool contexts", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const rpc = h.context(dir, { mode: "rpc", hasUI: true });
	h.emit("session_start", {}, rpc.ctx);
	await h.command("jobs").handler("", commandContext(rpc.ctx));
	await assert.rejects(() => h.tool("monitor_start").execute("c1", { command: "printf hi" }, undefined, undefined, rpc.ctx), /interactive Pi TUI/);
	h.emit("session_tree", {}, rpc.ctx);
	h.emit("session_shutdown", {}, rpc.ctx);
	assert.equal(rpc.statusCalls.length, 0);

	const tui = h.context(dir);
	tui.setConfirm(() => true);
	const started = await h.tool("monitor_start").execute("c2", { command: "sleep 0.08; printf ok" }, undefined, undefined, tui.ctx);
	assert.equal(tui.statuses.get("statusline:jobs"), "jobs 1");
	const read = await h.tool("monitor_read").execute("c3", { id: started.details!.job!.id, wait_ms: 2_000 }, undefined, undefined, rpc.ctx);
	assert.match(text(read), /ok/);
	assert.equal(rpc.statusCalls.length, 0);
	assert.equal(tui.statuses.get("statusline:jobs"), undefined);
	assert.deepEqual(tui.statusCalls.map(call => call.value), ["jobs 1", undefined]);
});

test("reset during a pending stop confirmation leaves the old branch alone", async t => {
	const h = createHarness(t);
	const dir = tempDir(t);
	const ctx = h.context(dir);
	ctx.setConfirm(() => true);
	const started = await h.tool("monitor_start").execute("c1", { command: "sleep 30" }, undefined, undefined, ctx.ctx);
	const id = started.details!.job!.id;
	const pid = started.details!.job!.pid!;
	let resolveStop!: (value: boolean) => void;
	ctx.setConfirm(() => new Promise<boolean>(resolve => { resolveStop = resolve; }));
	const pending = h.tool("monitor_stop").execute("c2", { id }, undefined, undefined, ctx.ctx);
	await waitUntil(() => ctx.confirms.length === 2, "stop confirmation");
	h.emit("session_tree", {}, ctx.ctx);
	resolveStop(true);
	const result = await pending;
	assert.equal(result.details!.stopped, false);
	assert.match(text(result), /session changed/);
	await waitUntil(() => !processAlive(pid), "reset process");
	assert.equal(h.activity.filter(event => event.id === id && event.state === "removed").length, 1);
	const listed = await h.tool("monitor_list").execute("c3", {}, undefined, undefined, ctx.ctx);
	assert.match(text(listed), /No background jobs/);
});
