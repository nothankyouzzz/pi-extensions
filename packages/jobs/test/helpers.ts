import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Activity } from "@nothankyouzzz/pi-contracts/activity";
import jobs from "../src/index.ts";

export const activityChannel = "pi.activity.v1";

export function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-jobs-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

export function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitUntil(check: () => boolean | Promise<boolean>, message = "condition", timeoutMs = 5_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		if (await check()) return;
		if (Date.now() >= end) assert.fail(`Timed out waiting for ${message}.`);
		await sleep(10);
	}
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export type ConfirmResult = boolean | Promise<boolean>;
export type ConfirmHandler = (title: string, message: string, options?: { signal?: AbortSignal }) => ConfirmResult;

export function createHarness(t: TestContext, options: { worker?: boolean } = {}) {
	t.mock.property(process, "env", {
		...process.env,
		PI_AGENT_ROLE: options.worker ? "worker" : "",
		PI_SUBAGENT_ID: "",
		PI_SWARM_MEMBER: "",
	});
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const tools = new Map<string, ToolDefinition<any, any, any>>();
	const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
	const activity: Activity[] = [];
	const messages: unknown[] = [];

	const listeners = new Map<string, Set<(event: unknown) => void>>();
	const events = {
		emit(channel: string, event: unknown) {
			if (channel === activityChannel) activity.push(structuredClone(event) as Activity);
			for (const fn of listeners.get(channel) ?? []) fn(event);
		},
		on(channel: string, handler: (event: unknown) => void) {
			const set = listeners.get(channel) ?? new Set<typeof handler>();
			listeners.set(channel, set);
			set.add(handler);
			return () => set.delete(handler);
		},
	};
	const pi = {
		events,
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		getActiveTools: () => [...tools.keys()],
		registerTool(tool: ToolDefinition<any, any, any>) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, options);
		},
		sendMessage(...args: unknown[]) {
			messages.push(args);
		},
	} as unknown as ExtensionAPI;

	jobs(pi);

	function context(cwd: string, overrides: Record<string, unknown> = {}) {
		const confirms: { title: string; message: string; options?: { signal?: AbortSignal } }[] = [];
		const notices: { text: string; level: string }[] = [];
		const statusCalls: { key: string; value: string | undefined }[] = [];
		const statuses = new Map<string, string | undefined>();
		let confirmHandler: ConfirmHandler = () => true;
		const ui = {
			confirm(title: string, message: string, options?: { signal?: AbortSignal }) {
				confirms.push({ title, message, options });
				return Promise.resolve(confirmHandler(title, message, options));
			},
			notify(text: string, level = "info") {
				notices.push({ text, level });
			},
			setStatus(key: string, value: string | undefined) {
				statusCalls.push({ key, value });
				statuses.set(key, value);
			},
		};
		const ctx = {
			ui,
			mode: "tui",
			hasUI: true,
			cwd,
			isProjectTrusted: () => true,
			signal: undefined,
			...overrides,
		} as unknown as ExtensionToolContext;
		return {
			ctx,
			confirms,
			notices,
			statusCalls,
			statuses,
			setConfirm(handler: ConfirmHandler) {
				confirmHandler = handler;
			},
		};
	}

	return {
		pi, handlers, tools, commands, activity, messages, context,
		emit(name: string, payload: unknown = {}, ctx?: unknown) {
			return handlers.get(name)?.(payload, ctx);
		},
		command(name: string) {
			const command = commands.get(name);
			assert.ok(command, `command ${name} is registered`);
			return command;
		},
		tool(name: string) {
			const tool = tools.get(name);
			assert.ok(tool, `tool ${name} is registered`);
			return tool;
		},
	};
}

export function commandContext(ctx: ExtensionToolContext, overrides: Record<string, unknown> = {}): ExtensionCommandContext {
	return { ...ctx, ...overrides } as unknown as ExtensionCommandContext;
}
