import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent,
	createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition,
	createLsToolDefinition, createPowerShellToolDefinition, createReadToolDefinition, createWriteToolDefinition,
	getSelectListTheme, keyText, type ExtensionCommandContext, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	Editor, matchesKey, truncateToWidth,
	type Component, type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { shortPath } from "@nothankyouzzz/pi-kit/format";
import { navigation, navStep, pair, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { answerText, plain, type TranscriptItem, type TranscriptView } from "./transcript.ts";

export interface Conversation {
	title: string;
	state: string;
	model?: string;
	cwd?: string;
	branch?: string;
	text: string;
	error?: string;
	transcript?: TranscriptView;
}

export type PreviewAction = "back" | "close" | "stop" | "closeAll";

export interface Source {
	current(): Conversation | undefined;
	subscribe(refresh: () => void): () => void;
	/** Read on demand: switching can change the label or remove permission for the editor. */
	message?: { label: string; send(text: string): Promise<void> };
	allowCloseAll?: boolean;
	/** Stable identity of this recipient. It changes on replacement, never on state updates. */
	identity?(): string | undefined;
	/** Move to an adjacent existing peer. Return true only when the identity changed. */
	move?(step: -1 | 1): boolean;
}

interface RecipientState {
	start: number;
	notice: string;
	draft: string;
	composing: boolean;
}

interface Screen {
	tui: TUI;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	done(action: PreviewAction): void;
	expanded: boolean;
}

// Use the host's public renderers only. Never dispatch a tool, resolve a
// third-party tool by name or ask the worker to replay a turn.
function definition(name: string, cwd: string) {
	switch (name) {
		case "bash": return createBashToolDefinition(cwd);
		case "powershell": return createPowerShellToolDefinition(cwd);
		case "read": return createReadToolDefinition(cwd);
		case "write": return createWriteToolDefinition(cwd);
		case "edit": return createEditToolDefinition(cwd);
		case "ls": return createLsToolDefinition(cwd);
		case "find": return createFindToolDefinition(cwd);
		case "grep": return createGrepToolDefinition(cwd);
		default: return {};
	}
}

function assistant(text: string): AssistantMessage {
	// Only the display fields are projected, never the provider envelope.
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as AssistantMessage;
}

function component(item: TranscriptItem, tui: TUI, cwd: string, expanded: boolean): Component {
	if (item.kind === "user") return new UserMessageComponent(item.text);
	if (item.kind === "assistant") return new AssistantMessageComponent(assistant(item.text));
	const tool = new ToolExecutionComponent(item.name, item.id, item.args, { showImages: false },
		definition(item.name, cwd) as ToolRenderers, tui, cwd);
	// A preview isn't the executor: don't start Pi's per-tool timers or
	// recalculate a diff against the current filesystem.
	if (expanded) tool.setExpanded(true);
	if (!item.running || item.output) {
		tool.updateResult({
			content: item.output ? [{ type: "text", text: item.output }] : [],
			isError: item.failed, durationMs: item.durationMs,
			details: item.diff ? { diff: item.diff } : undefined,
		}, item.running);
	}
	return tool;
}

const label = (text: string) => plain(text, 500).replace(/\s+/g, " ").trim();

export function workerTone(state: string) {
	switch (state) {
		case "failed": return "error";
		case "idle": return "success";
		case "stopped": return "dim";
		default: return "warning";
	}
}

function location(view: Conversation) {
	const path = shortPath(view.cwd ?? "");
	return label(path + (view.branch ? " (" + view.branch + ")" : ""));
}

export function conversation(source: Source, screen: Screen) {
	const { tui, keys, theme } = screen;
	let expanded = screen.expanded;
	let cached = new WeakMap<TranscriptItem, Component>();
	const rendered = new WeakMap<Component, { width: number; rows: readonly string[] }>();
	let stream: AssistantMessageComponent | undefined;
	let last = "";
	const expandKey = keyText("app.tools.expand");
	const switchKey = keyText("tui.input.tab") || "Tab";
	let start = Infinity, page = 1, total = 0;
	let tools: { row: number; height: number; tool: ToolExecutionComponent }[] = [];
	let editor: Editor | undefined;
	let sending = false;
	let notice = "";
	let closed = false;
	const states = new Map<string, RecipientState>();
	const key = () => source.identity?.() ?? source.current()?.title ?? "";
	let active = key();
	let switching = false;

	function close(action: PreviewAction) {
		if (closed) return;
		dispose();
		screen.done(action);
	}
	const refresh = () => {
		if (closed) return;
		if (!source.current()) return close("back");
		// A replacement worker reusing the old name is a different recipient.
		if (!switching && source.identity && key() !== active) return close("back");
		tui.requestRender();
	};
	const unsubscribe = source.subscribe(refresh);
	function dispose() {
		if (closed) return;
		closed = true;
		unsubscribe();
		editor = undefined;
		stream = undefined;
		tools = [];
		states.clear();
		cached = new WeakMap();
	}

	function scroll(to: number) {
		start = to + page >= total ? Infinity : Math.max(0, to);
		refresh();
	}

	function edit(initial = "") {
		const message = source.message;
		if (!message || sending || closed) return;
		const recipient = active;
		const instance = new Editor(tui, { borderColor: s => theme.fg("accent", s), selectList: getSelectListTheme() });
		instance.onSubmit = async text => {
			if (!text.trim() || sending || closed || editor !== instance) return;
			sending = true;
			editor = undefined;
			notice = "Sending…";
			start = Infinity;
			try {
				await message.send(text);
				if (!closed && active === recipient) notice = "";
			} catch (error) {
				if (!closed && active === recipient) notice = label(error instanceof Error ? error.message : "Message failed");
			} finally {
				sending = false;
				refresh();
			}
		};
		if (initial) instance.setText(initial);
		editor = instance;
	}

	function restore(recipient: string) {
		const saved = states.get(recipient);
		start = saved?.start ?? Infinity;
		notice = saved?.notice ?? "";
		editor = undefined;
		stream = undefined;
		last = "";
		tools = [];
		cached = new WeakMap();
		if (saved?.composing && source.message) edit(saved.draft);
	}

	function switchTo(step: -1 | 1) {
		const before = active;
		if (closed || sending || !source.move) return false;
		switching = true;
		let moved = false;
		try {
			moved = source.move(step);
		} catch (error) {
			notice = label(error instanceof Error ? error.message : "Switch failed");
			return false;
		} finally {
			switching = false;
		}
		if (!moved) return false;
		const next = key();
		if (!next || next === before) return false;
		states.set(before, {
			start, notice, composing: !!editor,
			draft: editor ? editor.getExpandedText() : "",
		});
		active = next;
		restore(next);
		refresh();
		return true;
	}

	function compose() {
		if (!source.message || sending) return;
		notice = "";
		edit();
		refresh();
	}

	function handleInput(data: string) {
		if (closed) return;
		if (source.move && !sending) {
			const step = keys.matches(data, "tui.input.tab") ? 1 : matchesKey(data, "shift+tab") ? -1 : 0;
			if (step) {
				if (!switchTo(step)) refresh();
				return;
			}
		}
		if (editor) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
				editor = undefined;
				const saved = states.get(active);
				if (saved) states.set(active, { ...saved, draft: "", composing: false });
			} else editor.handleInput(data);
			return refresh();
		}
		if (quitPanel(data)) return close("close");
		const nav = navigation(data, keys);
		if (nav === "cancel" || nav === "confirm") return close("back");
		if (matchesKey(data, "x")) return close("stop");
		if (matchesKey(data, "c") && source.allowCloseAll) return close("closeAll");
		if (matchesKey(data, "m")) return compose();
		if (keys.matches(data, "app.tools.expand") || (!expandKey && matchesKey(data, "ctrl+o"))) {
			expanded = !expanded;
			cached = new WeakMap();
			return refresh();
		}
		if (matchesKey(data, "home")) return scroll(0);
		if (matchesKey(data, "end")) return scroll(Infinity);
		if (nav) scroll(viewport(total, start, page).start + navStep(nav, page));
	}

	function transcript(view: Conversation, width: number) {
		const blocks: (readonly string[])[] = [];
		let length = 0;
		const append = (rows: readonly string[]) => { blocks.push(rows); length += rows.length; };
		tools = [];
		const log = view.transcript;
		if (log?.dropped) append([theme.fg("dim", " Earlier activity omitted")]);
		for (const item of log?.entries ?? []) {
			let child = cached.get(item);
			if (!child) {
				child = component(item, tui, view.cwd ?? "", expanded);
				cached.set(item, child);
			}
			// Transcript updates replace individual items. Reuse unchanged rows,
			// invalidating on width/theme/expansion changes and local tool clicks.
			let block = rendered.get(child);
			if (block?.width !== width) {
				block = { width, rows: child.render(width) };
				rendered.set(child, block);
			}
			if (child instanceof ToolExecutionComponent) tools.push({ row: length, height: block.rows.length, tool: child });
			append(block.rows);
		}
		if (view.text && (log?.streaming || !log?.entries.length)) {
			if (!stream || last !== view.text) {
				stream ??= new AssistantMessageComponent();
				stream.updateContent(assistant(answerText(view.text)), log?.streaming);
				last = view.text;
			}
			append(stream.render(width));
		} else {
			last = "";
			stream = undefined;
		}
		if (view.error) append(["", theme.fg("error", " " + label(view.error))]);
		return { length, slice(from: number, to: number) {
			const visible: string[] = [];
			let row = 0;
			for (const block of blocks) {
				if (row >= to) break;
				if (row + block.length > from) visible.push(...block.slice(Math.max(0, from - row), to - row));
				row += block.length;
			}
			return visible;
		} };
	}

	return {
		focused: false,
		capturesViewportInput: true,
		dispose,
		handleInput,
		invalidate() {
			cached = new WeakMap();
			stream = undefined;
			editor?.invalidate();
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed || editor) return;
			const top = viewport(total, start, page).start;
			if (event.type === "wheel") {
				scroll(top + (event.wheelDelta ?? 0));
				return { handled: true };
			}
			if (event.type !== "click" || event.y < 1 || event.y > page) return;
			const y = top + event.y - 1;
			const hit = tools.find(t => y >= t.row && y < t.row + t.height);
			if (hit) {
				rendered.delete(hit.tool);
				return hit.tool.handleMouse({ ...event, y: y - hit.row, height: hit.height });
			}
		},
		render(width: number) {
			const height = Math.max(1, tui.terminal.rows);
			const view = source.current();
			if (width < 1 || !view || closed) return [];
			const tag = theme.fg(workerTone(view.state), "● " + view.state);
			const title = theme.bold(theme.fg("accent", " " + label(view.title)));
			const columns = (left: string, right: string) => pair(left, right + " ", width, 9);
			const heading = columns(title, tag);
			const model = [view.model, view.transcript?.thinking].filter(Boolean).join(" · ");
			const footer = theme.fg("dim", columns(location(view), label(model)));
			const rule = theme.fg("border", "─".repeat(width));
			// Native components assume enough space for their padding. Clip
			// only the visible rows after rendering, never their cached arrays.
			const content = transcript(view, Math.max(16, width));
			if (editor) editor.focused = this.focused;
			const input = editor ? editor.render(Math.max(16, width)) : [];
			const compact = height < 7;
			const message = source.message;
			const tail = editor ? [theme.fg("accent", " " + (message?.label ?? "Message") + " · Enter send · Esc cancel"), ...input] :
				compact ? [] : [rule, "", rule];
			if (height >= 7) tail.push(footer);
			page = Math.max(1, height - 1 - tail.length);
			total = content.length;
			const range = viewport(total, start, page);
			if (range.end === total) start = Infinity;
			const lines = content.slice(range.start, range.end);
			while (lines.length < page) lines.push("");
			if (!compact && !editor) {
				const position = start === Infinity ? "" : `${range.end}/${total} · End follow`;
				const actions = ["Esc back"];
				if (position) actions.push(position);
				if (source.move) actions.push(switchKey + " switch");
				if (message) actions.push("m message");
				actions.push((expandKey || "Ctrl+O") + " tools", "↑↓ scroll", "x stop", "q close");
				tail[1] = theme.fg("muted", " " + (notice || actions.join(width < 64 ? "  " : "   ")));
			}
			const all = [heading, ...lines, ...tail];
			return all.slice(editor ? -height : 0, editor ? undefined : height)
				.map(line => truncateToWidth(line, width, "…"));
		},
	};
}

export async function preview(ctx: ExtensionCommandContext, source: Source): Promise<PreviewAction> {
	if (!source.current()) return "back";
	return ctx.ui.custom<PreviewAction>((tui, theme, keys, done) => conversation(source, {
		tui, theme, keys, done, expanded: ctx.ui.getToolsExpanded(),
	}), { overlay: true, overlayOptions: { width: "100%", margin: 0 } });
}
