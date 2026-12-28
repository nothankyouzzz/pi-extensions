import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const packages = readdirSync("packages", { withFileTypes: true })
	.filter(dir => dir.isDirectory()).map(dir => read(`packages/${dir.name}/package.json`));
const versions = new Map(packages.map(p => [p.name, p.version]));
const tarballs = packages.map(({ name, version }) => resolve("artifacts", `${name.slice(1).replace("/", "-")}-${version}.tgz`));
const dir = mkdtempSync(join(tmpdir(), "pi-extensions-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";

try {
	writeFileSync(join(dir, "package.json"), '{"private":true}');
	execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", ...tarballs], {
		cwd: dir, stdio: "inherit", timeout: 30000,
	});
	const paths = packages.map(pkg => join(dir, "node_modules", pkg.name));
	const license = readFileSync("LICENSE", "utf8");
	assert.match(license, /^MIT \+ No Capture License \(MITNC-1\.1\)\nSPDX-License-Identifier: LicenseRef-MITNC-1\.1\n/);
	const plugins = paths.filter((path, i) => {
		const manifest = read(join(path, "package.json"));
		assert.equal(manifest.license, "SEE LICENSE IN LICENSE");
		assert.equal(readFileSync(join(path, "LICENSE"), "utf8"), license, manifest.name);
		for (const [name, spec] of Object.entries(packages[i].dependencies ?? {})) {
			if (!spec.startsWith("workspace:")) continue;
			assert.ok(versions.has(name), name);
			assert.equal(manifest.dependencies?.[name], "^" + versions.get(name), manifest.name + " requires " + name);
		}
		return manifest.pi?.extensions?.length;
	});
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ packages: plugins }),
		noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
	});
	await loader.reload();
	const { errors, extensions, runtime } = loader.getExtensions();
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, plugins.length);
	for (const command of ["cd", "usage", "statusline", "metrics", "perf", "btw", "context", "subagents", "swarm"]) {
		assert.equal(extensions.filter(ext => ext.commands.has(command)).length, 1, command);
	}
	for (const tool of ["ask_question", "define_subagent", "invoke_subagent", "manage_subagents", "send_message",
		"swarm", "post_message", "read_board", "swarm_wait"]) {
		assert.equal(extensions.filter(ext => ext.tools.has(tool)).length, 1, tool);
	}
	const footer = extensions.find(ext => ext.commands.has("statusline"));
	assert.ok(!footer.commands.has("metrics") && !footer.handlers.has("message_update"));
	assert.ok(extensions.some(ext => ext.commands.has("metrics") && ext.handlers.has("message_update")));
	assert.deepEqual(runtime.pendingNativeProviderRegistrations.map(r => r.provider.id).sort(), ["openai", "openai-codex"]);
	assert.ok(extensions.some(ext => ext.handlers.has("input") && !ext.commands.has("usage")));
	console.log(`Loaded ${extensions.length} extensions from ${packages.length} offline tarballs.`);
	execFileSync(process.execPath, ["scripts/exercise.mjs", dir], { stdio: "inherit", timeout: 120000 });
} finally {
	rmSync(dir, { recursive: true, force: true });
}
