import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, panel, singleLine, viewport } from "@nothankyouzzz/pi-kit/ui";
import type { Row, Team } from "./team.ts";

function state(theme: Theme, row: Row) {
	const color = row.state === "failed" ? "error" : row.state === "idle" ? "success" : row.state === "stopped" ? "dim" : "warning";
	return theme.fg(color, row.state);
}

function activity(row: Row, theme: Theme, width: number) {
	const lines = [
		`${state(theme, row)}  ${singleLine(row.role)} · ${row.type}`,
		`${row.parent ? `From ${row.parent}` : "Top level"} · ${singleLine(row.model ?? "default model")}`,
		singleLine(row.cwd + (row.branch ? `  (${row.branch})` : "")),
		theme.fg("accent", "Recent activity"),
		...row.events.slice(-20).reverse().map(event => singleLine(event)),
	];
	if (row.error) lines.push(theme.fg("error", singleLine(row.error)));
	if (row.text) {
		lines.push(theme.fg("accent", "Latest reply"));
		for (const part of row.text.split("\n")) lines.push(...wrapTextWithAnsi(singleLine(part), Math.max(2, width)));
	}
	return lines;
}

interface Screen {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	render(): void;
	close(): void;
}

export function roster(team: Pick<Team, "rows" | "stop" | "subscribe" | "lifetime">, screen: Screen) {
	const { theme, keys } = screen;
	let selected: string | undefined;
	let inspect = false;
	let offset = 0;
	let page = 1;
	let confirm: string | undefined;
	let disposed = false;
	const unsubscribe = team.subscribe(screen.render);
	const dispose = () => {
		disposed = true;
		unsubscribe();
		team.lifetime.signal.removeEventListener("abort", close);
	};
	const close = () => {
		if (disposed) return;
		dispose();
		screen.close();
	};
	team.lifetime.signal.addEventListener("abort", close, { once: true });

	function current(rows: Row[]) {
		const index = rows.findIndex(r => r.id === selected);
		if (index >= 0) return index;
		selected = rows[0]?.id;
		confirm = undefined;
		inspect = false;
		offset = 0;
		return 0;
	}

	return {
		dispose,
		invalidate() {},
		handleInput(data: string) {
			if (disposed) return;
			const command = navigation(data, keys);
			const rows = team.rows();
			const index = current(rows);
			if (matchesKey(data, "q") || matchesKey(data, "ctrl+c")) return close();
			if (confirm) {
				if (matchesKey(data, "y")) void team.stop(confirm);
				confirm = undefined;
			} else if (command === "cancel" && !inspect) return close();
			else if (!selected) return;
			else if (command === "cancel" || command === "confirm") {
				inspect = !inspect;
				offset = 0;
			} else if (command) {
				const step = command === "up" ? -1 : command === "down" ? 1 : command === "pageUp" ? -page : page;
				if (inspect) offset = Math.max(0, offset + step);
				else selected = rows[Math.max(0, Math.min(rows.length - 1, index + step))].id;
			} else if (matchesKey(data, "x")) confirm = selected;
			else return;
			screen.render();
		},
		render(width: number) {
			const rows = team.rows();
			const index = current(rows);
			const row = rows[index];
			const height = Math.max(1, screen.height());
			page = Math.max(1, Math.min(24, height - 3));
			let title = `Subagents · ${rows.length}`;
			let body: string[];
			let hint = "↑↓ select · Enter inspect · x stop · q close";
			if (!row) {
				body = ["No active conversations. Start one with invoke_subagent."];
				hint = "q close";
			} else if (inspect) {
				const lines = activity(row, theme, width - 4);
				const { start, end } = viewport(lines.length, offset, page);
				offset = start;
				title = `${row.id} · ${start + 1}–${end}/${lines.length}`;
				body = lines.slice(start, end);
				hint = "↑↓ scroll · Esc back · x stop · q close";
			} else {
				const view = viewport(rows.length, index - Math.floor(page / 2), page);
				body = rows.slice(view.start, view.end).map(item => {
					const active = item.id === selected;
					const role = theme.fg(active ? "accent" : "text", singleLine(item.role));
					const id = width > 45 ? theme.fg("dim", `  ${item.id}`) : "";
					return `${active ? "› " : "  "}${cell(state(theme, item), 9)} ${item.parent ? "↳ " : ""}${role}${id}`;
				});
			}
			if (confirm) hint = `Stop ${confirm} and its descendants? y confirms`;
			if (height < 4) return body.slice(0, height).map(line => cell(line, width));
			return panel({ theme, width, title, body, hint });
		},
	};
}
