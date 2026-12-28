import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER, Editor, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cell, defineShortcuts, pair, panel, plainLine, viewport } from "@nothankyouzzz/pi-kit/extension";
import { clean, type Reply, type Thread } from "./thread.ts";

export const btwKeys = defineShortcuts("btw", "BTW", {
	hide: ["Alt+M", "Hide chat", "Hide an idle chat and keep its draft. /btw resumes it; Esc discards it."],
	copy: ["Alt+C", "Copy answer", "Copy the selected reply as Markdown."],
	insert: ["Alt+I", "Insert answer", "Append to the main draft and close, without sending. Ctrl+Enter also works."],
});

export interface SavedChat {
	turns: { question: string; reply: Reply }[];
	selected: number;
	offset: number;
	draft: string;
}

interface Screen {
	bindings?: typeof btwKeys.defaults;
	draft?: string;
	resume?: SavedChat;
	hide?(view: SavedChat): void;
	tui: TUI;
	theme: Theme;
	copy(text: string): Promise<void>;
	done(answer?: string): void;
	signal?: AbortSignal;
}

interface Exchange {
	question: string;
	markdown: Markdown;
	reply?: Reply;
}

export function chat(thread: Thread, initial: string, screen: Screen) {
	const { tui, theme, signal, bindings = btwKeys.defaults } = screen;
	const muted = (text: string) => theme.fg("muted", text);
	const accent = (text: string) => theme.fg("accent", text);
	const rule = (text: string) => theme.fg("borderMuted", text);
	const editor = new Editor(tui, { borderColor: rule, selectList: getSelectListTheme() });
	const turns: Exchange[] = (screen.resume?.turns ?? []).map(turn =>
		({ ...turn, markdown: new Markdown(turn.reply.text, 0, 0, getMarkdownTheme()) }));
	const draft = screen.resume?.draft ?? screen.draft;
	if (draft) editor.setText(clean(draft));
	let pending: AbortController | undefined;
	let partial = "";
	let selected = screen.resume?.selected ?? -1;
	let reveal = false;
	let closed = false;
	let error = "";
	let notice = "";
	let offset = screen.resume?.offset ?? Infinity, page = 1, total = 0;
	let targets: number[] = [];
	let inputRow = 0, inputCol = 0, inputWidth = 0;

	function refresh() {
		if (!closed) tui.requestRender();
	}

	function dispose() {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", cancel);
		pending?.abort();
		pending = undefined;
	}

	function close(answer?: string) {
		if (closed) return;
		dispose();
		screen.done(answer);
	}
	const cancel = () => close();

	function discard() {
		const last = turns.pop()!;
		pending?.abort();
		pending = undefined;
		partial = "";
		editor.disableSubmit = false;
		if (!editor.getText()) editor.setText(last.question);
		selected = turns.length - 1;
		offset = Infinity;
	}

	async function submit(question: string) {
		if (closed || pending || !question.trim()) return;
		const request = new AbortController();
		pending = request;
		partial = "";
		editor.disableSubmit = true;
		notice = error = "";
		offset = Infinity;
		const turn: Exchange = { question, markdown: new Markdown("", 0, 0, getMarkdownTheme()) };
		turns.push(turn);
		selected = turns.length - 1;
		refresh();
		try {
			const reply = await thread.ask(question, request.signal, delta => {
				if (pending !== request) return;
				partial += delta;
				refresh();
			});
			if (pending !== request) return;
			partial = "";
			turn.reply = reply;
			turn.markdown.setText(reply.text);
			pending = undefined;
			editor.disableSubmit = false;
		} catch (e) {
			if (pending !== request) return;
			discard();
			error = plainLine(e instanceof Error ? e.message : "Request failed.");
		}
		refresh();
	}

	function scroll(step: number) {
		const next = viewport(total, offset, page).start + step;
		offset = next + page >= total ? Infinity : Math.max(0, next);
		refresh();
	}

	async function copy(answer: string) {
		try {
			await screen.copy(answer);
			notice = "Copied to clipboard";
		} catch {
			notice = "Copy failed · Ctrl+Enter inserts into the main draft";
		}
		refresh();
	}

	function handleInput(data: string) {
		if (closed) return;
		notice = "";
		const answer = turns[selected]?.reply;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (!pending) return close();
			discard();
			notice = "Stopped · Your draft is ready to edit";
		} else if (matchesKey(data, bindings.hide.key)) {
			if (pending) notice = "Stop the current reply before hiding";
			else if (!screen.hide) notice = "Another chat is already hidden · /btw to resume it";
			else {
				screen.hide({
					turns: turns.flatMap(t => t.reply ? [{ question: t.question, reply: t.reply }] : []),
					selected, offset, draft: editor.getExpandedText(),
				});
				return close();
			}
		} else if (matchesKey(data, "pageUp")) return scroll(-page);
		else if (matchesKey(data, "pageDown")) return scroll(page);
		else if (!editor.getText() && matchesKey(data, "home")) return scroll(-Infinity);
		else if (!editor.getText() && matchesKey(data, "end")) return scroll(Infinity);
		else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			if (!pending && turns.length) {
				const step = matchesKey(data, "shift+tab") ? 1 : -1;
				selected = (selected + step + turns.length) % turns.length;
				reveal = true;
			}
		} else if (matchesKey(data, "ctrl+enter") || matchesKey(data, bindings.insert.key)) {
			if (answer) return close(answer.text);
		} else if (matchesKey(data, bindings.copy.key)) {
			if (answer) void copy(answer.text);
		} else {
			editor.handleInput(data);
		}
		refresh();
	}

	// Render only the side thread. Parent context belongs to the request,
	// never to the overlay or the clipboard.
	function transcript(width: number) {
		const lines: string[] = [];
		const starts: number[] = [];
		const content = Math.max(1, width - 2);
		if (!turns.length && !error) {
			lines.push(...wrapTextWithAnsi(muted("Questions and replies stay out of your main chat."), width));
		}
		for (const [i, turn] of turns.entries()) {
			if (i) lines.push("");
			starts.push(lines.length);
			const active = i === selected;
			const bg = (s: string) => theme.bg("userMessageBg", s);
			const question = wrapTextWithAnsi(clean(turn.question).replaceAll("\t", "    "), content);
			for (const [j, line] of question.entries()) {
				const lead = j ? "  " : accent("› ");
				lines.push(bg(lead + theme.fg("userMessageText", cell(line, content))));
			}
			const bar = active ? accent("▎ ") : rule("▎ ");
			if (!turn.reply && !partial) lines.push(bar + muted("Thinking…"));
			else {
				// Process deltas at display speed, not once for every token.
				if (!turn.reply) turn.markdown.setText(clean(partial));
				for (const line of turn.markdown.render(content)) lines.push(bar + line);
			}
			if (turn.reply?.limited) lines.push(bar + theme.fg("warning", "Output limit reached"));
		}
		if (error) lines.push(...wrapTextWithAnsi(theme.fg("error", error), width));
		if (reveal) {
			offset = starts[selected] ?? Infinity;
			reveal = false;
		}
		total = lines.length;
		const range = viewport(total, offset, page);
		if (range.end === total) offset = Infinity;
		targets = lines.slice(range.start, range.end).map((_, i) => starts.findLastIndex(row => row <= range.start + i));
		return { lines: lines.slice(range.start, range.end), end: range.end };
	}

	function help(width: number) {
		if (notice) return notice;
		const send = pending ? "Esc stop" : "Enter send";
		const select = turns.length > 1 ? "Tab select" : "";
		const actions = pending ? [send, "Type your next question while waiting"] :
			turns.length ? [send, select, bindings.copy.label + " copy", bindings.insert.label + " insert", "Esc close"] :
				[send, "Shift+Enter newline", "Esc close"];
		if (total > page) actions.splice(1, 0, "PgUp/Dn scroll");
		const hide = bindings.hide.label + " hide";
		if (!pending && screen.hide) actions.splice(-1, 0, hide);
		const text = actions.filter(Boolean).join("   ");
		if (visibleWidth(text) <= width) return text;
		if (pending) return "Esc stop";
		if (screen.hide && width >= 32) return `Enter send · ${hide} · Esc`;
		if (!turns.length) return "Enter send · Esc close";
		return width >= 33 ? `Tab · ${bindings.copy.label} copy · ${bindings.insert.label} insert` : `Enter · ${bindings.insert.label} · Esc`;
	}

	function heading(width: number, end: number) {
		const { parent } = thread;
		const source = !parent ? "Fresh" : parent.clipped ? "Recent only" : "Current chat";
		const detail = !parent ? "No parent context" : parent.clipped ? "Earlier text omitted" :
			parent.count + (parent.count === 1 ? " message" : " messages");
		const status = pending ? "Generating…" : offset !== Infinity ? end + "/" + total :
			turns.length > 1 ? "Answer " + (selected + 1) + "/" + turns.length : "";
		const label = (status ? accent(status) + "   " : "") + theme.fg(parent?.clipped ? "warning" : "muted", source);
		const full = label + muted(" · " + detail);
		const name = plainLine(thread.model);
		const model = visibleWidth(full) + visibleWidth(name) + 2 <= width ? name : name.slice(name.indexOf("/") + 1);
		const left = visibleWidth(full) + visibleWidth(model) + 2 <= width ? full : label;
		return pair(left, theme.bold(model), width, visibleWidth(left));
	}

	editor.onSubmit = question => { void submit(question); };
	signal?.addEventListener("abort", cancel, { once: true });
	if (signal?.aborted) cancel();
	else if (initial) void submit(initial);

	return {
		focused: false,
		capturesViewportInput: true,
		dispose: cancel, handleInput,
		invalidate() {
			editor.invalidate();
			for (const turn of turns) turn.markdown.invalidate();
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed) return;
			if (event.type === "wheel" && event.wheelDelta) {
				scroll(event.wheelDelta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left") return;
			if (event.y >= inputRow) {
				return editor.handleMouse({ ...event, y: event.y - inputRow + 1, x: event.x - inputCol, width: inputWidth });
			}
			const index = targets[event.y];
			if (pending || index === undefined || index < 0) return;
			selected = index;
			return { handled: true, render: true };
		},
		render(width: number) {
			if (closed || width <= 0) return [];
			const height = Math.max(1, Math.min(tui.terminal.rows - 2, Math.floor(tui.terminal.rows * 0.88)));
			const framed = width >= 25 && height >= 10;
			const pad = framed && width >= 56 ? " " : "";
			const inner = width - (framed ? 4 : 0) - 2 * pad.length;
			editor.focused = this.focused;
			// Editor reserves one cursor column. Its wrapper can't split a
			// single wide grapheme, so clip the final row, not its layout.
			inputWidth = Math.max(4, inner - 2);
			inputCol = (framed ? 2 : 0) + pad.length + 2;
			const input = editor.render(inputWidth);
			const placeholder = !editor.getText() && inner >= 24
				? muted(pending ? " Next question…" : turns.length ? " Ask a follow-up…" : " Ask a question…") : "";
			const prompt = input.slice(1, -1).map((line, i) => i ? "  " + line :
				accent("› ") + (placeholder ? line.trimEnd() + placeholder : line));
			const borders = height >= prompt.length + (framed ? 8 : 3);
			const composer = borders ? [rule("──") + input[0], ...prompt, rule("──") + input.at(-1)!] : prompt;
			const roomy = framed && height >= 16;
			const head = framed ? 1 + Number(roomy) : 0;
			page = Math.max(0, height - (framed ? 3 : 0) - head - composer.length - Number(roomy));
			const history = transcript(Math.max(12, inner));
			const body: string[] = [];
			if (framed) {
				body.push(heading(inner, history.end));
				if (roomy) body.push("");
			}
			targets = [...Array(head + Number(framed)).fill(-1), ...targets];
			body.push(...history.lines);
			if (roomy) body.push("");
			inputRow = Number(framed) + body.length + Number(borders);
			body.push(...composer);
			if (!framed) {
				const cursor = body.findIndex(line => line.includes(CURSOR_MARKER));
				const start = viewport(body.length, cursor < 0 ? Infinity : cursor - height + 1, height).start;
				inputRow -= start;
				return body.slice(start, start + height).map(line => truncateToWidth(line, width, "…"));
			}
			return panel({ theme, width, title: "BTW · Temporary chat", body: body.map(line => pad + cell(line, inner)),
				hint: muted(pad + help(inner)) });
		},
	};
}
