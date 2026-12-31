import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const excessSubscriptions = [];
process.on("warning", warning => {
	if (warning.name === "MaxListenersExceededWarning" && String(warning).includes("pi.settings.")) excessSubscriptions.push(warning);
});
const read = path => JSON.parse(readFileSync(path, "utf8"));
const packages = readdirSync("packages", { withFileTypes: true })
	.filter(dir => dir.isDirectory()).map(dir => read(`packages/${dir.name}/package.json`));
const versions = new Map(packages.map(p => [p.name, p.version]));
const tarballs = packages.map(({ name, version }) => resolve("artifacts", `${name.slice(1).replace("/", "-")}-${version}.tgz`));
const sandbox = mkdtempSync(join(tmpdir(), "pi-extensions-"));
const dir = join(sandbox, "combined");
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";

try {
	mkdirSync(dir);
	writeFileSync(join(dir, "package.json"), '{"private":true}');
	execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", ...tarballs], {
		cwd: dir, stdio: "inherit", timeout: 30000,
	});
	const paths = packages.map(pkg => join(dir, "node_modules", pkg.name));
	const license = readFileSync("LICENSE", "utf8");
	assert.match(license, /^MIT \+ No Capture License \(MITNC-1\.1\)\nSPDX-License-Identifier: LicenseRef-MITNC-1\.1\n/);
	const readme = readFileSync("README.md", "utf8");
	const resources = paths.filter((path, i) => {
		const manifest = read(join(path, "package.json"));
		assert.equal(manifest.name, packages[i].name);
		assert.equal(manifest.version, packages[i].version);
		const source = packages[i].repository.directory;
		assert.ok(readme.includes(`[${manifest.name.split("/").at(-1)}](${source})`), `Missing ${source} in README`);
		// pnpm pack only includes files in the manifest allowlist. Check package
		// guides and non-code resources too: registration doesn't read them.
		for (const guide of readdirSync(source).filter(name => name.endsWith(".md") && name !== "CHANGELOG.md")) {
			assert.equal(readFileSync(join(path, guide), "utf8"), readFileSync(join(source, guide), "utf8"), guide);
		}
		assert.equal(manifest.license, "SEE LICENSE IN LICENSE");
		assert.equal(readFileSync(join(path, "LICENSE"), "utf8"), license, manifest.name);
		for (const [name, spec] of Object.entries(packages[i].dependencies ?? {})) {
			if (!spec.startsWith("workspace:")) continue;
			assert.ok(versions.has(name), name);
			assert.equal(manifest.dependencies?.[name], "^" + versions.get(name), manifest.name + " requires " + name);
		}
		return manifest.pi?.extensions?.length || manifest.pi?.skills?.length;
	});

	for (const name of ["pi.png", "identity.ps1", "toast.ps1", "ICON-LICENSE.md"]) {
		const asset = join("src/windows", name);
		assert.deepEqual(readFileSync(join(dir, "node_modules/@nothankyouzzz/pi-activity", asset)),
			readFileSync(join("packages/activity", asset)), asset);
	}

	// Don't let personal skills satisfy package checks or collide with the fixtures.
	process.env.HOME = dir;
	async function load(sources, expectedSkills, home = dir) {
		const loader = new DefaultResourceLoader({
			cwd: home, agentDir: home, settingsManager: SettingsManager.inMemory({ packages: sources }),
			noThemes: true, noPromptTemplates: true, noContextFiles: true,
		});
		await loader.reload();
		const result = loader.getExtensions();
		const { skills, diagnostics } = loader.getSkills();
		assert.deepEqual(result.errors, []);
		assert.deepEqual(diagnostics, []);
		assert.deepEqual(skills.map(s => s.name).sort(), expectedSkills);
		return result;
	}
	// A running Pi can retain the previous package export map after /reload.
	// Use a second install path: a prior successful resolution on the ordinary
	// path must not make this compatibility check pass by accident.
	const warmDir = join(sandbox, "prior-map", "node_modules");
	const warm = paths.map((path, i) => {
		const target = join(warmDir, packages[i].name);
		cpSync(path, target, { recursive: true });
		return target;
	});
	const manifest = join(warmDir, "@nothankyouzzz/pi-kit/package.json");
	const previous = read(manifest);
	delete previous.exports["./extension/*"];
	writeFileSync(manifest, JSON.stringify(previous));
	const legacy = await load(warm.filter(path => read(join(path, "package.json")).pi),
		["batch", "review-change", "simplify", "verify"]);
	for (const ext of ["history", "metrics", "statusline", "doctor", "prefs"]) assert.ok(legacy.extensions.some(e => e.commands.has(ext)), ext);
	for (const name of ["context_search", "context_read", "context_stats", "context_compact", "task_write"]) {
		assert.ok(legacy.extensions.some(e => e.tools.has(name)), name);
	}
	assert.ok(legacy.extensions.some(e => e.commands.has("metrics") && e.handlers.has("message_update")));
	console.log("Loaded current extensions with the previous Pi Kit export map.");
	// The combined install can accidentally satisfy an undeclared import.
	// Keep each entry outside that tree with only its declared dependency closure.
	for (const path of resources) {
		const pkg = read(join(path, "package.json"));
		const home = join(sandbox, "single", pkg.name);
		const pending = new Set([pkg.name]);
		for (const name of pending) {
			const source = join(dir, "node_modules", name);
			cpSync(source, join(home, "node_modules", name), { recursive: true });
			for (const dep of Object.keys(read(join(source, "package.json")).dependencies ?? {})) pending.add(dep);
		}
		const entry = join(home, "node_modules", pkg.name);
		const skills = pkg.name === "@nothankyouzzz/pi-workflows" ? ["review-change", "simplify", "verify"] :
			pkg.name === "@nothankyouzzz/pi-swarm" ? ["batch"] : [];
		const single = await load([entry], skills, home);
		assert.equal(single.extensions.length, pkg.pi.extensions?.length ?? 0, pkg.name);
		if (pkg.name === "@nothankyouzzz/pi-doctor") {
			assert.equal(pending.size, 1, "Doctor must not depend on the suite it checks");
			assert.ok(single.extensions[0].commands.has("doctor") && single.extensions[0].tools.has("pi_diagnostics"));
		}
	}
	console.log(`Loaded ${resources.length} Pi packages individually with only declared dependencies.`);
	const swarm = join(dir, "node_modules/@nothankyouzzz/pi-swarm");
	const filtered = await load([{ source: swarm, skills: [] }], []);
	assert.ok(filtered.extensions.some(ext => ext.commands.has("swarm")));
	const { extensions, runtime } = await load(resources, ["batch", "review-change", "simplify", "verify"]);
	assert.equal(extensions.length, packages.filter(p => p.pi?.extensions?.length).length);
	for (const command of ["cd", "usage", "statusline", "metrics", "perf", "prefs", "btw", "context", "subagents", "swarm",
		"actions", "permissions", "artifacts", "checks", "memory", "insights", "recall",
		"doctor", "activity", "tasks", "jobs", "loop", "diff", "history", "sessions", "recap", "drafts", "plan", "goal", "rewind"]) {
		assert.equal(extensions.filter(ext => ext.commands.has(command)).length, 1, command);
	}
	for (const tool of ["ask_question", "define_subagent", "invoke_subagent", "manage_subagents", "send_message",
		"swarm", "post_message", "read_board", "swarm_wait", "activity_list", "pi_diagnostics", "context_search", "context_read", "context_stats",
		"context_compact", "task_write",
		"task_list", "change_summary", "present_plan", "goal_report",
		"job_start", "job_status", "job_stop", "workspace__read", "workspace__edit", "artifacts__read", "artifacts__search", "verify"]) {
		assert.equal(extensions.filter(ext => ext.tools.has(tool)).length, 1, tool);
	}
	assert.ok(!extensions.some(ext => ext.commands.has("checkpoint") || ext.tools.has("context_usage") || ext.tools.has("context_checkpoint")));
	for (const retired of ["task_create", "task_update", "task_get", "task_archive", "monitor_start", "monitor_list", "monitor_read", "monitor_stop"]) {
		assert.ok(!extensions.some(ext => ext.tools.has(retired)), retired);
	}
	const shortcuts = extensions.flatMap(ext => [...ext.shortcuts.keys()]);
	assert.equal(shortcuts.length, new Set(shortcuts).size, "extension shortcuts must be unique");
	for (const key of ["alt+i", "alt+s", "alt+x"]) assert.ok(shortcuts.includes(key), key);
	assert.ok(!extensions.some(ext => ext.commands.has("search")), "leave /search to web providers");
	assert.ok(!extensions.some(ext => ext.tools.has("history_search_sessions")), "cross-session agent access requires opt-in");
	const footer = extensions.find(ext => ext.commands.has("statusline"));
	assert.ok(!footer.commands.has("metrics") && !footer.handlers.has("message_update"));
	assert.ok(extensions.some(ext => ext.commands.has("metrics") && ext.handlers.has("message_update")));
	assert.deepEqual(runtime.pendingNativeProviderRegistrations.map(r => r.provider.id).sort(), ["openai", "openai-codex"]);
	assert.ok(extensions.some(ext => ext.handlers.has("input") && !ext.commands.has("usage")));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(excessSubscriptions, [], "settings discovery must stay under the default listener budget");
	console.log(`Loaded ${extensions.length} extensions and 4 skills from ${packages.length} offline tarballs.`);
	execFileSync(process.execPath, ["scripts/exercise.mjs", dir], { stdio: "inherit", timeout: 120000 });
} finally {
	rmSync(sandbox, { recursive: true, force: true });
}
