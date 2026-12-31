import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { initTheme, type ExtensionAPI, type RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { theme as testTheme } from "../../../test-utils/tui.ts";
import rewind from "../src/index.ts";

initTheme("dark");

export interface Notice { text: string; level: string }

export function tempWorkspace(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-rewind-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

export function harness(t: TestContext, options: { trusted?: boolean; mode?: "tui" | "rpc" | "print"; idle?: boolean } = {}) {
	const dir = tempWorkspace(t);
	const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
	const notices: Notice[] = [];
	const statuses = new Map<string, string>();
	const confirms: { title: string; message: string }[] = [];
	const tools = new Map<string, unknown>();
	const eventHandlers = new Map<string, ((data: unknown) => void)[]>();
	let command!: RegisteredCommand;
	let trusted = options.trusted ?? true;
	let mode = options.mode ?? "tui";
	let idle = options.idle ?? true;
	let confirmResult: boolean | ((title: string, message: string) => boolean | Promise<boolean>) = false;
	let component: Component | undefined;
	const tui = { terminal: { rows: 30, columns: 90 }, requestRender() {} };
	const ctx: any = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		cwd: dir,
		isProjectTrusted: () => trusted,
		isIdle: () => idle,
		signal: undefined,
		ui: {
			notify(text: string, level?: string) { notices.push({ text, level: level ?? "info" }); },
			setStatus(key: string, text: string | undefined) {
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			async confirm(title: string, message: string) {
				confirms.push({ title, message });
				return typeof confirmResult === "function" ? await confirmResult(title, message) : confirmResult;
			},
			custom(factory: (...args: any[]) => Component | Promise<Component>) {
				return new Promise(resolve => {
					Promise.resolve(factory(tui, testTheme, getKeybindings(), (value: unknown) => {
						component = undefined;
						resolve(value);
					})).then(next => { component = next; });
				});
			},
		},
	};
	const pi = {
		on(name: string, handler: (event: any, ctx: any) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => handlers.set(name, list.filter(h => h !== handler));
		},
		registerCommand(name: string, value: RegisteredCommand) {
			assert.equal(name, "rewind");
			command = value;
		},
		registerTool(name: string, tool: unknown) { tools.set(name, tool); },
		events: {
			on(name: string, handler: (data: unknown) => void) {
				const list = eventHandlers.get(name) ?? [];
				list.push(handler);
				eventHandlers.set(name, list);
				return () => {};
			},
			emit(name: string, data: unknown) {
				for (const handler of eventHandlers.get(name) ?? []) handler(data);
			},
		},
	} as unknown as ExtensionAPI;
	rewind(pi);

	const flush = () => new Promise(resolve => setImmediate(resolve));
	let counter = 0;
	const h = {
		flush,
		dir, notices, statuses, confirms, tools, handlers,
		ctx,
		setTrusted(value: boolean) { trusted = value; },
		setMode(value: "tui" | "rpc" | "print") { mode = value; ctx.mode = value; ctx.hasUI = value === "tui" || value === "rpc"; },
		setIdle(value: boolean) { idle = value; },
		setConfirm(value: boolean | ((title: string, message: string) => boolean | Promise<boolean>)) { confirmResult = value; },
		async emit(name: string, event: any, context: any = ctx) {
			for (const handler of handlers.get(name) ?? []) await handler(event, context);
		},
		async run(args: string) { return command.handler(args, ctx); },
		async panel(source: string, review?: string) {
			type Panel = (context: unknown, id?: string) => Promise<void>;
			let open: Panel | undefined;
			for (const handler of eventHandlers.get(`pi.activity.v1:panel:${source}`) ?? []) {
				handler((value: unknown) => {
					if (typeof value === "function") open ??= value as Panel;
				});
			}
			assert.ok(open, `no activity panel offered for ${source}`);
			return open(ctx, review);
		},
		draw(width = 90) {
			assert.ok(component, "no custom component open");
			return component!.render(width).map(stripTerminalSequences).join("\n");
		},
		rows(width = 90) {
			assert.ok(component, "no custom component open");
			return component!.render(width);
		},
		key(data: string) {
			assert.ok(component, "no custom component open");
			component!.handleInput?.(data);
		},
		async turn(index: number, body: () => Promise<void>) {
			await h.emit("turn_start", { type: "turn_start", turnIndex: index, timestamp: index });
			await body();
			await h.emit("turn_end", { type: "turn_end", turnIndex: index });
		},
		async beginTool(name: "edit" | "write", input: { path: string; [key: string]: unknown }) {
			const toolCallId = `${name}-${++counter}`;
			await h.emit("tool_call", { type: "tool_call", toolCallId, toolName: name, input });
			return { toolCallId, name, input };
		},
		async finishTool(call: { toolCallId: string; name: string; input: { path: string; [key: string]: unknown } }, isError = false) {
			await h.emit("tool_result", {
				type: "tool_result", toolCallId: call.toolCallId, toolName: call.name, input: call.input,
				content: [], details: undefined, isError,
			});
		},
		async edit(rel: string, oldText: string, newText: string, options: { turn?: number; fail?: boolean } = {}) {
			const file = join(dir, rel);
			const run = async () => {
				const call = await h.beginTool("edit", { path: rel, edits: [{ oldText, newText }] });
				if (!options.fail) {
					const current = readFileSync(file, "utf8");
					assert.ok(current.includes(oldText), `fixture oldText missing in ${rel}`);
					writeFileSync(file, current.replace(oldText, newText));
				}
				await h.finishTool(call, options.fail ?? false);
			};
			if (options.turn !== undefined) await h.turn(options.turn, run);
			else await run();
		},
		async write(rel: string, content: string, options: { turn?: number; fail?: boolean } = {}) {
			const file = join(dir, rel);
			const run = async () => {
				const call = await h.beginTool("write", { path: rel, content });
				if (!options.fail) {
					mkdirSync(dirname(file), { recursive: true });
					writeFileSync(file, content);
				}
				await h.finishTool(call, options.fail ?? false);
			};
			if (options.turn !== undefined) await h.turn(options.turn, run);
			else await run();
		},
	};
	return h;
}
