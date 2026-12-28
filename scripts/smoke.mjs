import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const packages = ["contracts", "openai", "clipboard-images", "session-cwd", "statusline", "metrics"].map(dir => read(`packages/${dir}/package.json`));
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
	const [contracts, ...plugins] = paths.map(path => {
		const manifest = read(join(path, "package.json"));
		assert.equal(manifest.license, "SEE LICENSE IN LICENSE");
		assert.equal(readFileSync(join(path, "LICENSE"), "utf8"), license, manifest.name);
		return manifest;
	});
	for (const [i, plugin] of plugins.entries()) {
		if (packages[i + 1].dependencies?.[contracts.name]) {
			assert.equal(plugin.dependencies?.[contracts.name], "^" + contracts.version, plugin.name);
		}
	}
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ packages: paths.slice(1) }),
		noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
	});
	await loader.reload();
	const { errors, extensions, runtime } = loader.getExtensions();
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, paths.length - 1);
	for (const command of ["cd", "usage", "statusline", "metrics", "perf"]) {
		assert.equal(extensions.filter(ext => ext.commands.has(command)).length, 1, command);
	}
	const footer = extensions.find(ext => ext.commands.has("statusline"));
	assert.ok(!footer.commands.has("metrics") && !footer.handlers.has("message_update"));
	assert.ok(extensions.some(ext => ext.commands.has("metrics") && ext.handlers.has("message_update")));
	assert.deepEqual(runtime.pendingNativeProviderRegistrations.map(r => r.provider.id).sort(), ["openai", "openai-codex"]);
	assert.ok(extensions.some(ext => ext.handlers.has("input") && !ext.commands.has("usage")));
	console.log("Loaded all extensions from offline tarballs.");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
