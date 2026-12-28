import { copyToClipboard, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { navigation, navStep, panel, quitPanel, viewport } from "./ui.ts";

export interface ErrorDialogOptions {
	title: string;
	summary: string;
	recovery: string;
	error: unknown;
}

const MAX_DETAILS = 8_000;

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]*):([^\s/@]+)@/gi;
const AUTH_HEADER = /\b((?:proxy-)?authorization\b["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',;]+/gi;
const AUTH_SCHEME = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const TOKEN_SHAPES = new RegExp(
	String.raw`\b(?:sk-[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|` +
		String.raw`gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|` +
		String.raw`AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,})\b`,
	"g",
);
const JWT = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
// Check the key before consuming its value: e.g. "https:" must not swallow a query token.
const KEY_VALUE = /(?<![A-Za-z0-9_.-])(["']?)(?=[a-z0-9_.-]*(?:api[-_]?key|access[-_]?key|secret|password|passwd|pwd|token|credential|cookie|private[-_]?key|session))([a-z0-9_.-]+)\1(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&;,}]+)/gi;

function redact(text: string): string {
	return text
		.replace(PRIVATE_KEY, "[redacted private key]")
		.replace(/\b((?:set-)?cookie\s*:\s*)[^\n]+/gi, "$1[redacted]")
		.replace(URL_CREDENTIALS, "$1[redacted]@")
		.replace(AUTH_HEADER, "$1[redacted]")
		.replace(AUTH_SCHEME, (_match, scheme: string) => `${scheme} [redacted]`)
		.replace(TOKEN_SHAPES, "[redacted]")
		.replace(JWT, "[redacted]")
		.replace(KEY_VALUE, (match, _quote, key: string, separator: string, value: string) => {
			const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
			const inner = quote ? value.slice(1, -1) : value;
			if (inner === "[redacted]") return match;
			return `${key}${separator}${quote}[redacted]${quote}`;
		});
}

/** Best effort for known credential formats. Never pass request payloads or environment dumps. */
function safeText(text: string, multiline: boolean): string {
	const stripped = stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/[\p{Bidi_Control}\u2028\u2029]/gu, " ");
	const cleaned = multiline
		? stripped.replace(/\t/g, "  ").replace(/\x1b/g, "")
			.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g, " ")
		: stripped.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
	return redact(cleaned);
}

/** Bound and validate the source separately. This is not a general secret detector. */
export function redactedLine(text: string): string {
	return safeText(text, false);
}

function describe(error: unknown, depth = 0): string {
	if (depth > 3) return "[cause chain truncated]";
	if (typeof error === "string") return error;
	if (error instanceof Error) {
		const head = error.stack || `${error.name || "Error"}: ${error.message}`;
		return error.cause !== undefined ? `${head}\nCaused by: ${describe(error.cause, depth + 1)}` : head;
	}
	if (error && typeof error === "object") {
		const record = error as Record<string, unknown>;
		if (typeof record.message === "string") {
			const name = typeof record.name === "string" && record.name ? `${record.name}: ` : "";
			const head = typeof record.stack === "string" ? record.stack : name + record.message;
			return record.cause !== undefined ? `${head}\nCaused by: ${describe(record.cause, depth + 1)}` : head;
		}
		// Unknown objects can contain arbitrary payloads, headers and request bodies.
		return "No error message available.";
	}
	if (error === undefined || error === null) return "Unknown error";
	try {
		return String(error);
	} catch {
		return "Unknown error";
	}
}

function detailsFor(error: unknown): string {
	let message: string;
	try { message = describe(error); }
	catch { return "No details available."; }
	const text = safeText(message.slice(0, MAX_DETAILS * 2), true).trim() || "No details available.";
	return text.length > MAX_DETAILS ? `${text.slice(0, MAX_DETAILS)}\n… details truncated` : text;
}

interface ErrorView {
	tui: TUI;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	title: string;
	summary: string;
	recovery: string;
	details: string;
	copy(text: string): Promise<void>;
	done(): void;
}

function errorDialog(view: ErrorView) {
	const { tui, theme, keys, done } = view;
	let expanded = false;
	let offset = 0;
	let page = 1;
	let notice: string | undefined;
	let cached: { width: number; expanded: boolean; rows: string[] } | undefined;
	let copying = false;
	let closed = false;

	function redraw() {
		if (!closed) tui.requestRender();
	}

	function close() {
		if (closed) return;
		closed = true;
		done();
	}

	async function copyDetails() {
		if (copying) return;
		copying = true;
		try {
			await view.copy(view.details);
			if (!closed) notice = "Copied sanitized details";
		} catch {
			if (!closed) notice = "Copy failed · press c to retry";
		} finally {
			copying = false;
		}
		redraw();
	}

	function handleInput(data: string) {
		if (closed) return;
		notice = undefined;
		if (keys.matches(data, "tui.select.cancel") || quitPanel(data)) return close();
		if (matchesKey(data, "c")) {
			void copyDetails();
			return;
		}
		if (matchesKey(data, "e") || keys.matches(data, "tui.select.confirm")) {
			expanded = !expanded;
			offset = 0;
			redraw();
			return;
		}
		const command = navigation(data, keys);
		const step = navStep(command, page);
		if (step) offset += step;
		else if (matchesKey(data, "home")) offset = 0;
		else if (matchesKey(data, "end")) offset = Infinity;
		else return;
		redraw();
	}

	function handleMouse(event: TuiMouseEvent) {
		if (event.type !== "wheel" || !event.wheelDelta) return;
		notice = undefined;
		offset += event.wheelDelta;
		redraw();
		return { handled: true, render: true };
	}

	function pickHint(inner: number, variants: string[]): string {
		return variants.find(hint => visibleWidth(hint) <= inner) ?? variants[variants.length - 1];
	}

	function layout(inner: number) {
		if (cached?.width === inner && cached.expanded === expanded) return cached.rows;
		const body: string[] = [
			...wrapTextWithAnsi(theme.fg("error", view.summary), inner),
			"",
			...wrapTextWithAnsi(theme.fg("accent", "Next: ") + view.recovery, inner),
		];
		if (expanded) {
			body.push(theme.fg("borderMuted", "─".repeat(inner)));
			for (const line of view.details.split("\n")) body.push(...wrapTextWithAnsi(line, inner));
		}
		cached = { width: inner, expanded, rows: body };
		return body;
	}

	function render(width: number): string[] {
		if (width <= 0) return [];
		const height = Math.max(1, tui.terminal.rows - 2);
		const framed = width >= 8 && height >= 4;
		const inner = framed ? width - 4 : width;
		const body = layout(inner);
		const capacity = framed ? Math.max(1, height - 3) : height;
		page = capacity;
		const range = viewport(body.length, offset, capacity);
		offset = range.start;
		const visible = body.slice(range.start, range.end);
		if (!framed) return visible.map(line => truncateToWidth(line, width, "…"));
		const more = body.length > capacity;
		const rangeLabel = `${range.start + 1}–${range.end}/${body.length}`;
		const hint = notice
			? pickHint(inner, [
				`${notice}   c copy   Esc close`,
				`${notice} · c · Esc`,
				notice,
			])
			: pickHint(inner, [
				[...(more ? ["↑↓ scroll", rangeLabel] : []), expanded ? "Enter hide" : "Enter details", "c copy", "Esc close"].join("   "),
				[...(more ? ["↑↓"] : []), expanded ? "Enter hide" : "Enter details", "c copy", "Esc"].join(" · "),
				[...(more ? ["↑↓"] : []), expanded ? "Enter" : "Details", "c copy", "Esc"].join(" · "),
				[expanded ? "Enter" : "Details", "c", "Esc"].join(" · "),
			]);
		return panel({ theme, width, title: view.title, body: visible, hint });
	}

	return {
		render,
		handleInput,
		handleMouse,
		invalidate() { cached = undefined; },
	};
}

function notifyFallback(ctx: ExtensionCommandContext, message: string) {
	if (!ctx.hasUI) return;
	try {
		ctx.ui?.notify(message, "error");
	} catch {
		// Noninteractive hosts may not provide a working notification surface.
	}
}

/**
 * Present an extension failure as a compact explanation, a recovery hint and
 * optional sanitized details. Interactive hosts get a dismissible overlay;
 * other hosts only receive a sanitized one-line notification.
 */
export async function showError(ctx: ExtensionCommandContext, options: ErrorDialogOptions): Promise<void> {
	const title = safeText(options.title, false) || "Extension error";
	const summary = safeText(options.summary, false) || "The extension could not complete.";
	const recovery = safeText(options.recovery, false);
	const compact = `${title}: ${summary}${recovery ? ` · ${recovery}` : ""}`;

	if (!ctx.hasUI || ctx.mode !== "tui") {
		notifyFallback(ctx, compact);
		return;
	}
	try {
		await ctx.ui.custom<void>((tui, theme, keys, done) =>
			errorDialog({ tui, theme, keys, title, summary, recovery, details: detailsFor(options.error), copy: copyToClipboard, done }),
		{ overlay: true, overlayOptions: { anchor: "center", width: 76, margin: 1 } });
	} catch {
		notifyFallback(ctx, compact);
	}
}
