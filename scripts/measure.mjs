/** Local, synthetic workloads. No model or real Pi profile. Run after pnpm build. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

if (!global.gc) throw new Error("Run node --expose-gc scripts/measure.mjs from the workspace root.");
const home = mkdtempSync(join(tmpdir(), "pi-measure-"));
Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: home, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });
const elapsed = async run => { const start = performance.now(); await run(); return performance.now() - start; };
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = value => Math.round(value * 100) / 100;

async function measure() {
	const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const packages = readdirSync("packages").map(name => resolve("packages", name))
		.filter(dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).pi);
	const loader = new DefaultResourceLoader({ cwd: home, agentDir: home,
		settingsManager: SettingsManager.inMemory({ packages }), noThemes: true, noPromptTemplates: true, noContextFiles: true });
	const load = async () => {
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
	};
	global.gc();
	const first = await elapsed(load);
	const count = loader.getExtensions().extensions.length;
	const again = await elapsed(load);
	const loadStats = { node: process.version, extensions: count, firstLoadMs: round(first), reloadMs: round(again) };
	if (process.argv.includes("--load-only")) return console.log(JSON.stringify(loadStats));

	const { showReport, showError } = await import("../packages/kit/src/extension.ts");
	const { getKeybindings } = await import("@earendil-works/pi-tui");
	const { theme } = await import("../test-utils/tui.ts");
	const { indexBranch, countHistory } = await import("../packages/history/src/history.ts");
	const rows = Array.from({length: 1000}, (_, i) => "Line " + i + " 中文 • Mixed widths ".repeat(4));
	const branch = rows.map((row, id) => ({ type: "message", id: String(id),
		message: { role: "user", content: (row + " local").repeat(50) } }));
	// Flatten strings before the measurement so the fixture itself is not counted.
	for (const entry of branch) entry.message.content.charCodeAt(0);
	const indexMs = [], queryMs = [], retained = [];
	for (let i = 0; i < 5; i++) {
		global.gc();
		const heap = process.memoryUsage().heapUsed;
		let index;
		indexMs.push(await elapsed(() => { index = indexBranch(branch); }));
		global.gc();
		retained.push((process.memoryUsage().heapUsed - heap) / 1048576);
		queryMs.push(await elapsed(() => assert.equal(countHistory(index, "mixed").all, rows.length)));
		index = undefined;
	}

	let view;
	const ctx = { hasUI: true, mode: "tui", ui: {
		custom(factory) { view = factory({ terminal: {rows: 28}, requestRender() {} }, theme, getKeybindings(), () => {}); },
	} };
	function frames() {
		const times = [];
		for (let pass = 0; pass < 6; pass++) {
			const start = performance.now();
			for (let i = 0; i < 100; i++) {
				view.handleInput(i % 40 < 20 ? "j" : "k");
				assert.ok(view.render(76).length > 0);
			}
			if (pass) times.push(performance.now() - start);
		}
		return round(median(times));
	}
	await showReport(ctx, { width: 76, title: () => "Report", rows: () => rows });
	const reportMs = frames();
	await showError(ctx, { title: "Test", summary: "Command error", recovery: "Review errors", error: rows.join("\n") });
	view.handleInput("e");
	const detailsMs = frames();
	console.log(JSON.stringify({ ...loadStats,
		indexMs: round(median(indexMs)), retainedIndexMiB: round(median(retained)), firstQueryMs: round(median(queryMs)),
		report100FramesMs: reportMs, details100FramesMs: detailsMs }));
}
try { await measure(); } finally { rmSync(home, { recursive: true, force: true }); }
