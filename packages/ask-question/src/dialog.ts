import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, type KeybindingsManager, matchesKey, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { navigation } from "@nothankyouzzz/pi-kit/ui";
import { type Item, layout, type Page, type Preview, previewLayout } from "./layout.ts";
import { type Answer, answered, plain, type Question, summary } from "./questions.ts";

type Result = Answer[] | null;

function dialog(questions: Question[], tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: Result) => void) {
	const answers: Answer[] = questions.map(q => ({ id: q.id, question: q.prompt, selected: [], custom: null }));
	const history: { tab: number; cursor: number; answer: Answer }[] = [];
	const batch = questions.length > 1;
	const cursors = new Array<number>(questions.length + 1).fill(0);
	let tab = 0;
	let input: Input | undefined;
	let warning = "";
	let scroll: number | undefined = 0;
	let view: ReturnType<typeof layout> | undefined;
	let preview: (Preview & { scroll: number; page: number }) | undefined;
	let dirty = true;
	let closed = false;

	function finish(value: Result) {
		if (closed) return;
		closed = true;
		done(value);
	}

	function visit(target: number) {
		tab = target;
		scroll = cursors[tab] <= 0 ? 0 : undefined;
		view = undefined;
	}

	function focus(index: number) {
		const q = questions[tab];
		const count = q ? q.options.length + Number(q.custom) + Number(q.multiple) : answers.length + 1;
		cursors[tab] = Math.max(0, Math.min(index, count - 1));
		scroll = undefined;
	}

	function change(selected: string[], custom: string | null) {
		const answer = answers[tab];
		history.push({ tab, cursor: cursors[tab], answer });
		answers[tab] = { ...answer, selected, custom };
	}

	function advance() {
		if (!answered(answers[tab])) {
			warning = "Space: choose at least one";
			return;
		}
		if (!batch) return finish(answers);
		const next = answers.findIndex((a, i) => i > tab && !answered(a));
		cursors[questions.length] = 0;
		visit(next < 0 ? questions.length : next);
	}

	function edit() {
		const q = questions[tab];
		const field = new Input({ prompt: "", placeholder: "Your answer", placeholderStyle: s => theme.fg("dim", s) });
		field.setValue(answers[tab].custom ?? "");
		field.onSubmit = value => {
			const text = plain(value);
			if (!text) {
				warning = "Type an answer or press Esc to go back";
				return;
			}
			change(q.multiple ? answers[tab].selected : [], text);
			input = undefined;
			advance();
		};
		input = field;
		scroll = undefined;
	}

	function activate(toggle = false) {
		const cursor = cursors[tab];
		if (cursor < 0) return focus(0);
		const q = questions[tab];
		if (!q) {
			if (cursor > 0) return visit(cursor - 1);
			const missing = answers.findIndex(a => !answered(a));
			return missing === -1 ? finish(answers) : visit(missing);
		}
		const a = answers[tab];
		if (cursor === q.options.length && q.custom) {
			if (toggle && a.custom) return change(a.selected, null);
			return edit();
		}
		const option = q.options[cursor];
		if (option && !q.multiple) change([option.label], null);
		if (option && q.multiple && toggle) {
			const picked = new Set(a.selected);
			if (!picked.delete(option.label)) picked.add(option.label);
			return change(q.options.map(o => o.label).filter(label => picked.has(label)), a.custom);
		}
		advance();
	}

	function openPreview() {
		const q = questions[tab];
		const option = q?.options[cursors[tab]];
		if (!option) return;
		preview = { title: `Preview · ${q.header}`, label: option.label, description: option.description || undefined, scroll: 0, page: 1 };
	}

	function navigate(data: string) {
		const action = navigation(data, keys);
		if (action === "cancel" || matchesKey(data, "escape")) finish(null);
		else if (action === "confirm") activate();
		else if (action === "up") focus(cursors[tab] - 1);
		else if (action === "down") focus(cursors[tab] + 1);
		else if (action === "pageUp" || action === "pageDown") {
			if (view) scroll = view.start + view.size * (action === "pageUp" ? -1 : 1);
		} else if (matchesKey(data, "home")) focus(0);
		else if (matchesKey(data, "end")) focus(Infinity);
		else if (matchesKey(data, "p") && questions[tab]?.options[cursors[tab]]) openPreview();
		else if (matchesKey(data, "space") && questions[tab]) activate(true);
		else if (matchesKey(data, "u") || keys.matches(data, "tui.editor.undo")) {
			const previous = history.pop();
			if (!previous) return;
			answers[previous.tab] = previous.answer;
			visit(previous.tab);
			focus(previous.cursor);
		} else if (batch && (keys.matches(data, "tui.input.tab") || matchesKey(data, "right"))) {
			visit((tab + 1) % cursors.length);
		} else if (batch && (matchesKey(data, "shift+tab") || matchesKey(data, "left") || matchesKey(data, "backspace"))) {
			visit((tab + cursors.length - 1) % cursors.length);
		}
	}

	function page(): Page {
		const key = keys.getKeys("tui.select.confirm")[0];
		const confirm = key === "enter" ? "Enter" : key || "Click";
		const labels = batch ? questions.map((q, i) => `${answered(answers[i]) ? "✓ " : ""}${q.header}`).concat("Review") : [];
		const q = questions[tab];
		if (!q) {
			const missing = answers.filter(a => !answered(a)).length;
			return {
				title: "Review", tab, labels, hint: `${confirm} send or edit · ← back · u undo · Esc cancel`,
				items: [
					{ label: missing ? `Answer remaining questions (${missing})` : "Send answers" },
					...answers.map(a => ({ label: `${a.id}: ${a.question}`, description: summary(a) || "Not answered" })),
				],
			};
		}
		const answer = answers[tab];
		const picked = new Set(answer.selected);
		const items: Item[] = q.options.map(o => {
			const selected = picked.has(o.label);
			const mark = q.multiple ? (selected ? "[x] " : "[ ] ") : (selected ? "✓ " : "");
			const label = /^\(recommended\)|\(recommended\)$/i.test(o.label) ? theme.bold(o.label) : o.label;
			return { label: mark + label, description: o.description };
		});
		if (q.custom) items.push({ label: answer.custom ? `✓ Other: ${answer.custom}` : "Write an answer…", input });
		if (q.multiple) items.push({ label: batch ? "Continue" : "Send answer" });
		const title = `${batch ? `${tab + 1}/${questions.length}` : q.header} · ${q.multiple ? "Pick one or more" : "Pick one"}`;
		const hint = input ? "Enter save · Esc discard edit" : [
			...(q.options[cursors[tab]] ? ["p preview"] : []), ...(q.multiple ? ["Space toggle"] : []),
			`${confirm} confirm`, "Esc cancel", "↑↓ move", ...(batch ? ["Tab switch"] : []), "u undo",
		].join(" · ");
		return { title, tab, labels, prompt: q.prompt, items, hint: warning || hint };
	}

	return {
		focused: false,
		cancel() { finish(null); },
		dispose() { closed = true; },
		invalidate() {
			dirty = true;
			input?.invalidate();
		},
		render(width: number) {
			const height = tui.terminal.rows;
			if (width < 1 || height < 1) return [];
			if (preview) {
				const shown = previewLayout(theme, preview, width, height, preview.scroll);
				preview.scroll = shown.start;
				preview.page = Math.max(1, shown.size);
				return shown.lines;
			}
			if (view && (view.width !== width || view.height !== height)) {
				if (cursors[tab] >= 0) scroll = undefined;
			} else if (view && !dirty && (!input || input.focused === this.focused)) return view.lines;
			if (input) input.focused = this.focused;
			view = layout(theme, page(), width, height, cursors[tab], scroll);
			dirty = false;
			cursors[tab] = view.active;
			return view.lines;
		},
		handleInput(data: string) {
			if (closed) return;
			dirty = true;
			warning = "";
			if (preview) {
				if (matchesKey(data, "ctrl+c")) finish(null);
				else if (matchesKey(data, "escape") || matchesKey(data, "p") || keys.matches(data, "tui.select.cancel")) {
					preview = undefined;
					view = undefined;
				} else {
					const action = navigation(data, keys);
					if (action === "up") preview.scroll = Math.max(0, preview.scroll - 1);
					else if (action === "down") preview.scroll += 1;
					else if (action === "pageUp") preview.scroll = Math.max(0, preview.scroll - preview.page);
					else if (action === "pageDown") preview.scroll += preview.page;
					else if (matchesKey(data, "home")) preview.scroll = 0;
					else if (matchesKey(data, "end")) preview.scroll = Infinity;
				}
			} else if (!input) navigate(data);
			else if (matchesKey(data, "escape")) input = undefined;
			else if (matchesKey(data, "ctrl+c")) finish(null);
			else {
				input.handleInput(data);
				// Input can receive literal terminal controls in bracketed paste.
				if (input && /[\x00-\x1f\x7f-\x9f]/.test(input.getValue())) input.setValue(plain(input.getValue()));
			}
			if (!closed) tui.requestRender();
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed) return;
			if (preview) {
				if (event.type !== "wheel") return;
				preview.scroll = Math.max(0, preview.scroll + Math.trunc(event.wheelDelta ?? 0));
				dirty = true;
				return { handled: true, render: true };
			}
			if (!view) return;
			if (event.type === "wheel") {
				if (!input) scroll = view.start + Math.trunc(event.wheelDelta ?? 0);
			} else if (event.type === "click" && event.button === "left") {
				const hit = view.hit(event.x, event.y);
				if (!hit) return;
				warning = "";
				if (input) {
					if (hit.item === cursors[tab]) input.handleMouse({ ...event, x: hit.x, y: 0, width: hit.width, height: 1 });
				} else if (hit.tab !== undefined) visit(hit.tab);
				else if (hit.item !== undefined) {
					scroll = view.start;
					cursors[tab] = hit.item;
					activate(hit.item < (questions[tab]?.options.length ?? 0));
				}
			} else return;
			dirty = true;
			return { handled: true, render: !closed };
		},
	};
}

export async function ask(ui: ExtensionUIContext, questions: Question[], signal?: AbortSignal): Promise<Result> {
	if (signal?.aborted) return null;
	let cancel: (() => void) | undefined;
	try {
		return await ui.custom<Result>((tui, theme, keys, done) => {
			const component = dialog(questions, tui, theme, keys, done);
			cancel = component.cancel;
			signal?.addEventListener("abort", cancel, { once: true });
			if (signal?.aborted) queueMicrotask(cancel);
			return component;
		}, {
			overlay: true, overlayOptions: { width: 88 },
			blocked: { kind: "question", message: "Waiting for your answers" },
		});
	} finally {
		if (cancel) signal?.removeEventListener("abort", cancel);
	}
}
