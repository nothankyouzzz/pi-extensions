import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { navigation, panel, plainLine, viewport } from "@nothankyouzzz/pi-kit/ui";

export type Decision = "approve" | "revise" | "cancel";

const CHOICES: readonly { value: Decision; label: string }[] = [
	{ value: "approve", label: "Approve" },
	{ value: "revise", label: "Revise" },
	{ value: "cancel", label: "Cancel" },
];

const FULL_HINT = "←→ choose · Enter confirm · Esc cancel · ↑↓ scroll";
const SHORT_HINT = "←→ · Enter · Esc · ↑↓";

function wrapPlan(plan: string, width: number): string[] {
	const rows: string[] = [];
	for (const raw of plan.replace(/\r\n?/g, "\n").split("\n")) {
		const clean = plainLine(raw);
		if (!clean) rows.push("");
		else rows.push(...wrapTextWithAnsi(clean, Math.max(1, width)));
	}
	return rows.length ? rows : [""];
}

function choiceBar(theme: Theme, width: number, index: number): string {
	const plain = CHOICES.map((choice, i) => i === index ? `[${choice.label}]` : ` ${choice.label} `).join(" ");
	if (visibleWidth(plain) <= width) {
		return truncateToWidth(CHOICES.map((choice, i) => i === index
			? theme.fg("accent", `[${choice.label}]`)
			: theme.fg("muted", ` ${choice.label} `)).join(" "), width, "…");
	}
	return truncateToWidth(theme.fg("accent", `‹ ${CHOICES[index].label} ›`), width, "…");
}

function hintFor(width: number): string {
	if (visibleWidth(FULL_HINT) <= width) return FULL_HINT;
	if (visibleWidth(SHORT_HINT) <= width) return SHORT_HINT;
	return "↑↓ Esc";
}

export interface ReviewScreen extends Component {
	focused: boolean;
	cancel(): void;
	dispose(): void;
}

export function createReview(plan: string, tui: TUI, theme: Theme, keys: KeybindingsManager, done: (choice: Decision) => void): ReviewScreen {
	let choice = CHOICES.length - 1; // Default to Cancel; approval needs a deliberate choice.
	let offset = 0;
	let page = 1;
	let closed = false;

	function finish(value: Decision) {
		if (closed) return;
		closed = true;
		done(value);
	}

	return {
		focused: false,
		cancel() { finish("cancel"); },
		dispose() { closed = true; },
		invalidate() {},
		handleInput(data: string) {
			if (closed) return;
			const action = navigation(data, keys);
			if (action === "cancel" || matchesKey(data, "escape")) return finish("cancel");
			if (action === "confirm") return finish(CHOICES[choice].value);
			if (matchesKey(data, "right") || matchesKey(data, "tab") || keys.matches(data, "tui.input.tab")) {
				choice = (choice + 1) % CHOICES.length;
			} else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
				choice = (choice + CHOICES.length - 1) % CHOICES.length;
			} else if (action === "up") offset -= 1;
			else if (action === "down") offset += 1;
			else if (action === "pageUp") offset -= page;
			else if (action === "pageDown") offset += page;
			else if (matchesKey(data, "home")) offset = 0;
			else if (matchesKey(data, "end")) offset = Infinity;
			else return;
			tui.requestRender();
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			offset += Math.trunc(event.wheelDelta);
			tui.requestRender();
			return { handled: true, render: true };
		},
		render(width: number) {
			if (closed || width < 1) return [];
			const height = Math.max(1, tui.terminal.rows);
			if (height === 1) return [choiceBar(theme, width, choice)];
			const framed = width >= 12 && height >= 5;
			const inner = framed ? width - 4 : width;
			const rows = wrapPlan(plan, Math.max(1, inner));
			const reserveChoices = 1;
			const reserveHint = !framed && height >= 3 ? 1 : 0;
			const capacity = Math.max(1, height - (framed ? 3 : 0) - reserveChoices - reserveHint);
			page = capacity;
			const maxStart = Math.max(0, rows.length - capacity);
			offset = Math.max(0, Math.min(offset, maxStart));
			const { start, end } = viewport(rows.length, offset, capacity);
			offset = start;
			const body = rows.slice(start, end);
			const choices = choiceBar(theme, inner, choice);
			const hint = hintFor(inner);
			if (framed) {
				const title = rows.length > capacity ? `Plan review · ${start + 1}–${end}/${rows.length}` : "Plan review";
				return panel({ theme, width, title, body: [...body, choices], hint });
			}
			return [...body, choices, ...(reserveHint ? [theme.fg("dim", hint)] : [])]
				.slice(0, height)
				.map(line => truncateToWidth(line, width, "…"));
		},
	};
}

export async function reviewPlan(
	ui: Pick<ExtensionUIContext, "custom">,
	plan: string,
	signal?: AbortSignal,
): Promise<Decision> {
	if (signal?.aborted) return "cancel";
	let abort: (() => void) | undefined;
	try {
		return await ui.custom<Decision>((tui, theme, keys, done) => {
			const screen = createReview(plan, tui, theme, keys, done);
			abort = screen.cancel;
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) queueMicrotask(abort);
			return screen;
		}, {
			overlay: true,
			overlayOptions: { anchor: "center", width: 88, margin: 1 },
			blocked: { kind: "question", message: "Waiting for plan review" },
		});
	} finally {
		if (abort) signal?.removeEventListener("abort", abort);
	}
}
