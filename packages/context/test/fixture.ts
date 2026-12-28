import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { SessionManager, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { inspect } from "../src/inspect.ts";

export function tool(name: string, description = "private description"): ToolInfo {
	return {
		name, description, parameters: { type: "object" }, exposure: "direct",
		sourceInfo: { path: "private source", scope: "temporary", origin: "top-level", source: "sdk" },
	};
}

export function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-context-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const session = SessionManager.inMemory(cwd);
	const pi: Parameters<typeof inspect>[0] = {
		getSettings: () => ({}), getActiveTools: () => [], getAllTools: () => [],
	};
	const ctx: Parameters<typeof inspect>[1] = {
		getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
		getSystemPrompt: () => "root",
		getSystemPromptOptions: () => ({ cwd }),
		sessionManager: session,
		model: { provider: "fixture", id: "local/test", contextWindow: 200_000 },
	};
	return { pi, ctx, session };
}
