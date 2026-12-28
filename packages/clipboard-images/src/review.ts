import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Image, getCapabilities, matchesKey, truncateToWidth,
	type Component, type KeybindingsManager,
} from "@earendil-works/pi-tui";
import { cell, navigation, navStep, plainLine, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { inspectAttachment, matchesAttachment, type Attachment } from "./attachments.ts";

export interface StagedEntry { marker: string; attachment: Attachment; }

export interface ReviewControls {
	inline?: boolean;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(): void;
	entries(): readonly StagedEntry[];
	remove(marker: string): boolean;
}

export type ImageReviewComponent = Component & { close(): void; dispose(): void };

type Preview = { marker: string; status: "loading" | "ready" | "changed" | "unsupported"; mimeType?: string; data?: string; image?: Image };

export function createReview(controls: ReviewControls): ImageReviewComponent {
	const { theme, keys } = controls;
	let selected = 0, closed = false, notice = "", loadId = 0;
	let preview: Preview | undefined;

	const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));
	const refresh = () => { if (!closed) controls.redraw(); };
	const apply = (id: number, value: Preview) => {
		if (closed || id !== loadId) return;
		preview = value;
		controls.redraw();
	};

	function finish() {
		if (closed) return;
		closed = true;
		loadId++;
		preview = undefined;
		controls.close();
	}

	function load() {
		const entry = controls.entries()[selected];
		const id = ++loadId;
		preview = entry ? { marker: entry.marker, status: "loading" } : undefined;
		if (!entry) return;
		inspectAttachment(entry.attachment, controls.inline !== false && getCapabilities().images !== null).then(
			info => apply(id, !info
				? { marker: entry.marker, status: matchesAttachment(entry.attachment) ? "unsupported" : "changed" }
				: { marker: entry.marker, status: "ready", mimeType: info.mimeType, data: info.data }),
			() => apply(id, { marker: entry.marker, status: "changed" }),
		);
	}

	function select(index: number) {
		const list = controls.entries();
		if (!list.length) return;
		const next = clamp(index, list.length - 1);
		if (next === selected && preview?.marker === list[next]!.marker) return;
		selected = next;
		notice = "";
		load();
		refresh();
	}

	function removeSelected() {
		const entry = controls.entries()[selected];
		if (!entry) return;
		if (!controls.remove(entry.marker)) {
			notice = "Could not remove the image; draft unchanged.";
			return refresh();
		}
		loadId++;
		notice = `Removed ${entry.marker}.`;
		const left = controls.entries();
		selected = left.length ? clamp(selected, left.length - 1) : 0;
		if (left.length) load();
		else preview = undefined;
		refresh();
	}

	load();

	return {
		close: finish,
		dispose() { closed = true; loadId++; preview = undefined; },
		invalidate() { if (preview) preview.image = undefined; },
		handleInput(data: string) {
			if (closed) return;
			const action = navigation(data, keys);
			if (action === "cancel" || action === "confirm" || matchesKey(data, "escape") || quitPanel(data)) return finish();
			const list = controls.entries();
			if (!list.length) return;
			if (matchesKey(data, "delete") || matchesKey(data, "backspace")) return removeSelected();
			if (action === "up" || action === "down" || action === "pageUp" || action === "pageDown") {
				const page = action === "pageUp" || action === "pageDown" ? Math.max(1, Math.min(4, list.length)) : 1;
				select(selected + navStep(action, page));
			}
		},
		render(width: number) {
			if (closed || width < 1) return [];
			const list = controls.entries();
			selected = list.length ? clamp(selected, list.length - 1) : 0;
			const height = Math.max(1, Math.min(24, controls.height()));
			if (height <= 1) return [truncateToWidth(theme.fg("accent", "Staged images"), width, "…")];
			const title = list.length ? `Staged images · ${list.length}` : "Staged images";
			const lines = [truncateToWidth(theme.bold(theme.fg("accent", title)), width, "…")];
			const bodyLimit = height - 1;
			if (!list.length) {
				if (lines.length < bodyLimit) lines.push(truncateToWidth(theme.fg("muted", "No staged images in the editor."), width, "…"));
			} else {
				const entry = list[selected]!;
				const room = bodyLimit - lines.length;
				const listRows = Math.max(1, Math.min(list.length, room >= 4 ? Math.min(4, room - 2) : 1));
				const view = viewport(list.length, selected - Math.floor(listRows / 2), listRows);
				for (let i = view.start; i < view.end; i++) {
					const item = list[i]!, active = i === selected;
					const row = plainLine(item.marker) + (matchesAttachment(item.attachment) ? "" : " · file changed");
					const prefix = theme.fg(active ? "accent" : "dim", active ? "› " : "  ");
					lines.push(truncateToWidth(prefix + theme.fg(active ? "text" : "muted", cell(row, Math.max(1, width - 2))), width, "…"));
				}
				const current = matchesAttachment(entry.attachment);
				const shown = preview?.marker === entry.marker ? preview : undefined;
				const inline = controls.inline !== false && getCapabilities().images !== null;
				const [state, color]: readonly [string, "dim" | "success" | "warning"] = !current || shown?.status === "changed" ? ["File changed or removed. Paste it again.", "warning"]
					: shown?.status === "unsupported" ? ["Unsupported image type.", "warning"]
					: shown?.status === "ready" ? [`Ready · ${shown.mimeType ?? "image"}` + (inline && shown.data ? "" : " · no inline preview"), "success"]
					: ["Checking attachment...", "dim"] as const;
				let remaining = bodyLimit - lines.length;
				if (remaining > 0) {
					if (remaining >= 3) { lines.push(theme.fg("borderMuted", "─".repeat(width))); remaining--; }
					lines.push(truncateToWidth(theme.fg(color, `Selected ${plainLine(entry.marker)} · ${state}`), width, "…"));
					remaining--;
				}
				if (remaining > 0 && current && inline && width >= 8 && shown?.status === "ready" && shown.data && shown.mimeType) {
					shown.image ??= new Image(shown.data, shown.mimeType, { fallbackColor: text => theme.fg("dim", text) },
						{ maxWidthCells: Math.min(width, 28), maxHeightCells: 5 });
					const imageLines = shown.image.render(width);
					if (imageLines.length <= remaining) lines.push(...imageLines);
					else lines.push(truncateToWidth(theme.fg("dim", "Inline preview hidden: panel too short."), width, "…"));
				}
			}
			if (lines.length > bodyLimit) lines.length = bodyLimit;
			const hint = notice || (list.length ? "↑↓ select · Del remove · Esc close" : "Esc close");
			lines.push(truncateToWidth(theme.fg("dim", plainLine(hint)), width, "…"));
			return lines;
		},
	};
}
