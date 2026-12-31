import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

function testEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || key === "GIT_INDEX_FILE" || key === "GIT_EXTERNAL_DIFF" || key.startsWith("GIT_CONFIG_")) {
			delete env[key];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_SYSTEM = "/dev/null";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_PAGER = "cat";
	env.PAGER = "cat";
	return env;
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: testEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function makeRepo(t: TestContext, branch = "main"): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-diff-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", branch);
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "user.name", "Test");
	return cwd;
}

export function write(cwd: string, path: string, content: string | Buffer) {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), content);
}

export function commit(cwd: string, message = "commit") {
	git(cwd, "add", "-A", "--");
	git(cwd, "commit", "-q", "-m", message);
}
