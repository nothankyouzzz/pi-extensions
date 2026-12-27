import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const packages = ["contracts", "openai", "clipboard-images"].map(dir => read(`packages/${dir}/package.json`));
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
	const [contracts, openai] = paths.map(path => {
		const manifest = read(join(path, "package.json"));
		assert.equal(manifest.license, "SEE LICENSE IN LICENSE");
		assert.equal(readFileSync(join(path, "LICENSE"), "utf8"), license, manifest.name);
		return manifest;
	});
	assert.equal(openai.dependencies[contracts.name], "^" + contracts.version);
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ packages: paths.slice(1) }),
		noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
	});
	await loader.reload();
	const { errors, extensions, runtime } = loader.getExtensions();
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, 2);
	assert.ok(extensions.some(ext => ext.commands.has("usage")));
	assert.deepEqual(runtime.pendingNativeProviderRegistrations.map(r => r.provider.id).sort(), ["openai", "openai-codex"]);
	assert.ok(extensions.some(ext => ext.handlers.has("input") && !ext.commands.has("usage")));
	console.log("Loaded both extensions from offline tarballs.");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
