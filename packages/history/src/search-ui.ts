import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { navStep, navigation, panel, plainLine, viewport } from "@nothankyouzzz/pi-kit/extension";
import { clipText, formatTime, printableQuery, sanitizeLine } from "./text.ts";
import type { CitedMessage, SessionSearchHit } from "./search.ts";

export interface SearchPanelControls {
	hits: readonly SessionSearchHit[];
	query: string;
	allProjects: boolean;
	partial?: boolean;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	done(): void;
	read(hit: SessionSearchHit): Promise<CitedMessage | undefined>;
}

interface PreviewState {
	hit: SessionSearchHit;
	text?: CitedMessage;
	loading?: boolean;
	error?: string;
	offset: number;
}

const roleLabel = (role: "user" | "assistant") => role === "user" ? "User" : "Assistant";
const clip = (value: string, width: number) => clipText(plainLine(value), Math.max(1, width)).text;

export function createSearchPanel(controls: SearchPanelControls) {
	const { theme, keys, hits } = controls;
	let selected = 0, offset = 0, page = 1, closed = false, request = 0;
	let preview: PreviewState | undefined;
	let previewCache: { key: string; lines: string[] } | undefined;

	const finish = () => {
		if (closed) return;
		closed = true;
		request++;
		controls.done();
	};
	const leavePreview = () => {
		preview = undefined;
		previewCache = undefined;
		request++;
		controls.redraw();
	};
	const openPreview = () => {
		const hit = hits[selected];
		if (!hit) return;
		const token = ++request;
		preview = { hit, loading: true, offset: 0 };
		previewCache = undefined;
		controls.redraw();
		controls.read(hit).then(message => {
			if (closed || token !== request) return;
			preview = message ? { hit, text: message, offset: 0 }
				: { hit, error: "Cited message is no longer available.", offset: 0 };
			previewCache = undefined;
			controls.redraw();
		}).catch(() => {
			if (closed || token !== request) return;
			preview = { hit, error: "Could not read the cited message.", offset: 0 };
			previewCache = undefined;
			controls.redraw();
		});
	};
	const previewLines = (inner: number) => {
		if (!preview) return [];
		const key = `${inner}:${preview.text?.text ?? preview.error ?? "loading"}`;
		if (previewCache?.key === key) return previewCache.lines;
		const { hit } = preview;
		const time = formatTime(hit.timestamp);
		const where = (controls.allProjects && hit.cwd ? plainLine(sanitizeLine(hit.cwd)) + " · " : "") + plainLine(sanitizeLine(hit.path));
		const lines = [
			theme.fg("accent", `[${plainLine(sanitizeLine(hit.entryId))}] ${roleLabel(hit.role)}${time ? ` · ${time}` : ""}`),
			theme.fg("dim", where),
			"",
		];
		if (preview.loading) lines.push(theme.fg("dim", "Reading cited message…"));
		else if (preview.error) lines.push(theme.fg("error", preview.error));
		else if (preview.text) {
			for (const paragraph of preview.text.text.split("\n")) {
				lines.push(...(paragraph ? wrapTextWithAnsi(paragraph, Math.max(1, inner)) : [""]));
			}
		}
		previewCache = { key, lines };
		return lines;
	};

	return {
		close: finish,
		dispose() { closed = true; request++; },
		invalidate() { previewCache = undefined; },
		handleInput(data: string) {
			if (closed) return;
			if (matchesKey(data, "ctrl+c")) return finish();
			const command = navigation(data, keys);
			if (preview) {
				if (command === "cancel" || command === "confirm") return leavePreview();
				const step = navStep(command, page);
				if (step) {
					preview.offset = Math.max(0, preview.offset + step);
					controls.redraw();
				}
				return;
			}
			if (command === "cancel" || matchesKey(data, "q")) return finish();
			if (command === "confirm") return openPreview();
			if (command === "up" || command === "down" || command === "pageUp" || command === "pageDown") {
				const delta = command === "up" ? -1 : command === "down" ? 1 : command === "pageUp" ? -page : page;
				selected = Math.max(0, Math.min(hits.length - 1, selected + delta));
				controls.redraw();
			}
		},
		handleMouse(event: { type: string; wheelDelta?: number }) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			if (preview) preview.offset = Math.max(0, preview.offset + Math.trunc(event.wheelDelta));
			else selected = Math.max(0, Math.min(hits.length - 1, selected + Math.trunc(event.wheelDelta)));
			controls.redraw();
			return { handled: true };
		},
		render(width: number) {
			if (closed || width <= 0) return [];
			const height = Math.max(1, Math.min(28, controls.height()));
			const framed = width >= 8, inner = framed ? Math.max(1, width - 4) : width;
			const capacity = Math.max(0, height - (framed ? 3 : 0));
			let body: string[], title: string, hint: string;
			if (preview) {
				const lines = previewLines(inner);
				const range = viewport(lines.length, preview.offset, Math.max(1, capacity));
				preview.offset = range.start;
				page = Math.max(1, range.end - range.start);
				body = lines.slice(range.start, range.end);
				title = `Search · Message · [${plainLine(sanitizeLine(preview.hit.entryId))}]`;
				hint = "↑↓ scroll · PgUp/PgDn · Esc back to results";
			} else {
				const lines: string[] = [];
				if (!hits.length) {
					lines.push(theme.fg("dim", `No visible user or assistant messages match "${printableQuery(controls.query)}".`));
				} else {
					for (let i = 0; i < hits.length; i++) {
						const hit = hits[i], active = i === selected, time = formatTime(hit.timestamp);
						const label = `[${plainLine(sanitizeLine(hit.entryId))}] ${roleLabel(hit.role)}${time ? ` · ${time}` : ""} — ${plainLine(hit.snippet)}`;
						const where = (controls.allProjects && hit.cwd ? plainLine(sanitizeLine(hit.cwd)) + " · " : "") + plainLine(sanitizeLine(hit.path));
						lines.push(theme.fg(active ? "accent" : "text", (active ? "› " : "  ") + clip(label, Math.max(12, inner - 2))));
						lines.push(theme.fg("dim", "    " + clip(where, Math.max(12, inner - 4))));
					}
				}
				const row = selected * 2;
				if (capacity > 0) {
					if (capacity === 1) offset = row;
					else {
						if (row < offset) offset = row;
						if (row + 2 > offset + capacity) offset = Math.max(0, row + 2 - capacity);
					}
				}
				const range = viewport(lines.length, offset, Math.max(1, capacity));
				offset = range.start;
				page = Math.max(1, Math.floor(capacity / 2));
				body = lines.slice(range.start, range.end);
				title = `Search${controls.partial ? " · partial" : ""} · ${controls.allProjects ? "All projects" : "This project"} · ${hits.length} ${hits.length === 1 ? "match" : "matches"}`;
				hint = "↑↓ move · Enter view cited message · Esc close";
			}
			return panel({ theme, width, title, body: body.slice(0, capacity), hint }).slice(0, height);
		},
	};
}
