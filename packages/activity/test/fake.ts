import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { activityExtension, type ActivityExtensionOptions } from "../src/index.ts";

type Command = {
	description: string;
	getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
	handler: (args: string, ctx: ExtensionContext) => unknown;
};

export interface Notice {
	message: string;
	type: string | undefined;
}

type InputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

export function context(notices: Notice[] = []) {
	const calls = { select: 0, confirm: 0, input: 0, custom: 0, editor: 0 };
	const inputListeners = new Set<InputHandler>();
	const ui = {
		notify(message: string, type?: string) { notices.push({ message, type }); },
		onTerminalInput(handler: InputHandler) {
			inputListeners.add(handler);
			return () => { inputListeners.delete(handler); };
		},
		select() { calls.select++; throw new Error("unexpected picker"); },
		confirm() { calls.confirm++; throw new Error("unexpected confirm"); },
		input() { calls.input++; throw new Error("unexpected input"); },
		editor() { calls.editor++; throw new Error("unexpected editor"); },
		custom() { calls.custom++; throw new Error("unexpected custom"); },
		setEditorText() { throw new Error("unexpected editor write"); },
		setStatus() { throw new Error("unexpected status write"); },
	};
	const terminalInput = (data: string) => {
		let current = data;
		for (const handler of [...inputListeners]) {
			const result = handler(current);
			if (result?.consume) return true;
			if (result?.data !== undefined) current = result.data;
		}
		return false;
	};
	return {
		value: { mode: "tui", hasUI: true, ui } as unknown as ExtensionContext,
		ui: ui as unknown as ExtensionContext["ui"],
		notices,
		calls,
		terminalInput,
		inputListeners,
	};
}

export function host(options: ActivityExtensionOptions = {}) {
	const handlers = new Map<string, ((event: unknown, ctx?: ExtensionContext) => unknown)[]>();
	const subscriptions = new Map<string, Set<(data: unknown) => void>>();
	const flags = new Map<string, boolean | string | undefined>();
	const flagOverrides = new Map<string, boolean | string | undefined>();
	const commands = new Map<string, Command>();
	const tools = new Map<string, ToolDefinition>();
	const wakes = { sendMessage: 0, sendUserMessage: 0, input: 0 };
	const events = {
		emit(channel: string, data: unknown) {
			for (const handler of [...(subscriptions.get(channel) ?? [])]) handler(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			let set = subscriptions.get(channel);
			if (!set) subscriptions.set(channel, set = new Set());
			set.add(handler);
			return () => { set.delete(handler); };
		},
	};
	const pi = {
		events,
		on(event: string, handler: (event: unknown, ctx?: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const at = list.indexOf(handler);
				if (at >= 0) list.splice(at, 1);
			};
		},
		registerFlag(name: string, config: { default?: boolean | string }) { flags.set(name, config.default); },
		getFlag(name: string) { return flagOverrides.has(name) ? flagOverrides.get(name) : flags.get(name); },
		registerCommand(name: string, command: Command) { commands.set(name, command); },
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		sendMessage() { wakes.sendMessage++; throw new Error("activity must not wake the model"); },
		sendUserMessage() { wakes.sendUserMessage++; throw new Error("activity must not wake the model"); },
	} as unknown as ExtensionAPI;
	activityExtension(pi, { desktopFile: "", ...options });
	const fire = async (event: string, data: unknown = {}, ctx?: ExtensionContext) => {
		for (const handler of handlers.get(event) ?? []) await handler(data, ctx);
	};
	const call = async (name: string, input: unknown) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`Missing tool ${name}`);
		const result = await tool.execute("call", input, new AbortController().signal, undefined, {} as never);
		const part = result.content[0];
		if (part?.type !== "text") throw new Error("Expected text tool result");
		return JSON.parse(part.text);
	};
	return { pi, events, handlers, subscriptions, flags, flagOverrides, commands, tools, wakes, fire, call };
}
