import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, truncateToWidth,
	type Component, type KeybindingsManager, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cell, navStep, navigation, panel, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import {
	excerpt, formatTime, roleLabel, selectMessageLines, selectionLabel,
	type SelectionInput, type TextSelection, type VisibleMessage,
} from "./selection.ts";

export interface PickerControls<T> {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(result: T | undefined): void;
}

export type PickerComponent = Component & { close(): void };

function frame(width: number, height: number) {
	const sized = Math.max(1, Math.min(26, height));
	const framed = width >= 8 && sized >= 4;
	return { framed, inner: framed ? width - 4 : width, page: Math.max(1, framed ? sized - 3 : sized) };
}

/** Two-step scoped selection: pick a visible message, then its lines. With a
 * direct source the picker starts in line mode and Esc closes instead of going
 * back. Messages are newest first. In the line step Space marks an anchor, `a`
 * selects all lines, and Enter uses the range or current line. */
export function createSelectionPicker(
	messages: readonly VisibleMessage[],
	controls: PickerControls<TextSelection>,
	direct?: SelectionInput,
): PickerComponent {
	const { theme, keys } = controls;
	const directMode = direct !== undefined;
	let step: "message" | "line" = directMode ? "line" : "message";
	let selected = 0, cursor = 0, anchor: number | undefined, page = 1, closed = false;
	let current: SelectionInput | undefined = direct;
	let lines: string[] = direct ? direct.text.split("\n") : [];

	const finish = (value?: TextSelection) => {
		if (closed) return;
		closed = true;
		controls.close(value);
	};
	const range = () => anchor === undefined
		? [cursor, cursor] as const
		: [Math.min(anchor, cursor), Math.max(anchor, cursor)] as const;

	function chooseMessage() {
		const message = messages[selected];
		if (!message) return;
		current = message;
		lines = message.text.split("\n");
		cursor = 0;
		anchor = undefined;
		step = "line";
		controls.redraw();
	}
	function moveMessage(delta: number) {
		if (!messages.length || !delta) return;
		selected = Math.max(0, Math.min(messages.length - 1, selected + delta));
		controls.redraw();
	}
	function moveLine(next: number) {
		const clamped = Math.max(0, Math.min(lines.length - 1, next));
		if (clamped === cursor) return;
		cursor = clamped;
		controls.redraw();
	}
	function messageRow(message: VisibleMessage, active: boolean, width: number) {
		const wide = width >= 36;
		const badge = wide ? roleLabel(message.role) : message.role === "user" ? "U" : "A";
		const badgeWidth = wide ? 9 : 1;
		const time = width >= 56 ? formatTime(message.timestamp) : "";
		const timeCell = time ? theme.fg("muted", cell(time, 16)) + " " : "";
		const textWidth = Math.max(0, width - 2 - badgeWidth - 1 - (time ? 17 : 0));
		const cursorMark = theme.fg(active ? "accent" : "dim", active ? "› " : "  ");
		const role = theme.fg(active ? "accent" : message.role === "user" ? "accent" : "success", cell(badge, badgeWidth));
		const body = cell(theme.fg("text", excerpt(message.text, Math.max(20, textWidth))), textWidth);
		return truncateToWidth(cursorMark + role + " " + timeCell + body, width, "…");
	}
	function lineRow(index: number, inner: number) {
		const [lo, hi] = range();
		const active = index === cursor || (anchor !== undefined && index >= lo && index <= hi);
		const marker = index === cursor ? "›"
			: anchor !== undefined && index === anchor ? "◆"
			: anchor !== undefined && index >= lo && index <= hi ? "│" : " ";
		const lead = theme.fg(active ? "accent" : "dim", cell(marker, 1)) + " "
			+ theme.fg(active ? "accent" : "dim", cell(String(index + 1), 3)) + " ";
		const text = cell(lines[index] || "␤", Math.max(0, inner - 6));
		return truncateToWidth(lead + theme.fg(active ? "accent" : "text", text), inner, "…");
	}

	return {
		invalidate() {},
		close() { finish(undefined); },
		handleMouse(event: TuiMouseEvent) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			const delta = Math.trunc(event.wheelDelta);
			if (step === "message") moveMessage(delta);
			else moveLine(cursor + delta);
			return { handled: true };
		},
		handleInput(data: string) {
			if (closed) return;
			if (quitPanel(data)) return finish(undefined);
			if (matchesKey(data, "home")) return step === "message" ? moveMessage(-selected) : moveLine(0);
			if (matchesKey(data, "end")) return step === "message" ? moveMessage(messages.length) : moveLine(lines.length - 1);
			const nav = navigation(data, keys);
			if (step === "message") {
				if (nav === "cancel") return finish(undefined);
				if (nav === "confirm") return chooseMessage();
				if (nav) moveMessage(navStep(nav, page));
				return;
			}
			if (nav === "cancel") {
				if (directMode) return finish(undefined);
				step = "message";
				anchor = undefined;
				controls.redraw();
				return;
			}
			if (nav === "confirm") {
				if (!current) return;
				const [lo, hi] = range();
				return finish(selectMessageLines(current, lo, hi));
			}
			if (matchesKey(data, "space")) {
				anchor = anchor === undefined ? cursor : undefined;
				controls.redraw();
				return;
			}
			if (matchesKey(data, "a")) {
				anchor = 0;
				cursor = lines.length - 1;
				controls.redraw();
				return;
			}
			if (nav) moveLine(cursor + navStep(nav, page));
		},
		render(width: number) {
			if (closed || width <= 0) return [];
			const { framed, inner, page: size } = frame(width, controls.height());
			page = size;
			const body: string[] = [];
			let title: string, hint: string;
			if (step === "message") {
				if (!messages.length) body.push(theme.fg("muted", cell("No visible user or assistant messages on this branch.", inner)));
				else {
					const view = viewport(messages.length, selected - Math.floor(page / 2), page);
					for (let i = view.start; i < view.end; i++) body.push(messageRow(messages[i], i === selected, inner));
				}
				title = `Actions · Pick a message${messages.length ? ` · ${selected + 1}/${messages.length}` : ""}`;
				hint = messages.length ? "↑↓ move   Enter choose   Esc close" : "Esc close";
			} else {
				if (!current) return [];
				const [lo, hi] = range();
				const view = viewport(lines.length, cursor - Math.floor(page / 2), page);
				for (let i = view.start; i < view.end; i++) body.push(lineRow(i, inner));
				title = [
					"Actions", selectionLabel(current), `${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
					...(current.truncated ? ["truncated"] : []),
					...(anchor !== undefined ? [lo === hi ? `line ${lo + 1}` : `lines ${lo + 1}–${hi + 1}`] : []),
				].join(" · ");
				hint = anchor === undefined
					? "↑↓ move   Space mark   a all   Enter use line   Esc back"
					: "↑↓ extend   Space clear   a all   Enter use lines   Esc back";
			}
			if (!framed) return body.map(line => truncateToWidth(line, width, "…"));
			return panel({ theme, width, title, body, hint });
		},
	};
}
