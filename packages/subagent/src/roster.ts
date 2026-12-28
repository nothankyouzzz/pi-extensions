import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, viewport } from "@nothankyouzzz/pi-kit/extension";
import { preview, workerTone } from "@nothankyouzzz/pi-workers/extension";
import type { Row, Team } from "./team.ts";

interface Screen {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	render(): void;
	close(id?: string): void;
}

export function roster(team: Pick<Team, "rows" | "stop" | "subscribe" | "lifetime">, screen: Screen, selected?: string) {
	const { theme, keys } = screen;
	let page = 1;
	let confirm: string | undefined;
	let disposed = false;
	const unsubscribe = team.subscribe(screen.render);
	function dispose() {
		if (disposed) return;
		disposed = true;
		unsubscribe();
		team.lifetime.signal.removeEventListener("abort", cancel);
	}
	function close(id?: string) {
		if (disposed) return;
		dispose();
		screen.close(id);
	}
	const cancel = () => close();
	team.lifetime.signal.addEventListener("abort", cancel, { once: true });

	function current(rows: Row[]) {
		const index = rows.findIndex(r => r.id === selected);
		if (index >= 0) return index;
		selected = rows[0]?.id;
		confirm = undefined;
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
			} else if (command === "cancel") return close();
			else if (!selected) return;
			else if (command === "confirm") return close(selected);
			else if (command) {
				const step = navStep(command, page);
				selected = rows[Math.max(0, Math.min(rows.length - 1, index + step))].id;
			} else if (matchesKey(data, "x")) confirm = selected;
			else return;
			screen.render();
		},
		render(width: number) {
			const rows = team.rows();
			const index = current(rows);
			const height = Math.max(1, screen.height());
			page = Math.max(1, Math.min(24, height - 3));
			const view = viewport(rows.length, index - Math.floor(page / 2), page);
			const body = rows.slice(view.start, view.end).map(item => {
				const active = item.id === selected;
				const state = theme.fg(workerTone(item.state), item.state);
				const role = theme.fg(active ? "accent" : "text", plainLine(item.role));
				const id = width > 45 ? theme.fg("dim", `  ${item.id}`) : "";
				return `${active ? "› " : "  "}${cell(state, 9)} ${item.parent ? "↳ " : ""}${role}${id}`;
			});
			if (!rows.length) body.push("No active conversations. Start one with invoke_subagent.");
			let hint = rows.length ? "↑↓ select · Enter preview · x stop · q close" : "q close";
			if (confirm) hint = `Stop ${confirm} and its descendants? y confirms`;
			if (height < 4) return body.slice(0, height).map(line => cell(line, width));
			return panel({ theme, width, title: `Subagents · ${rows.length}`, body, hint });
		},
	};
}

export async function show(team: Team, ctx: ExtensionCommandContext) {
	const { signal } = team.lifetime;
	let selected: string | undefined;
	while (!signal.aborted) {
		const id = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => roster(team, {
			theme, keys, render: () => tui.requestRender(), close: done, height: () => tui.terminal.rows - 2,
		}, selected), { overlay: true, overlayOptions: { width: 90, margin: 1 } });
		if (!id || signal.aborted) return;
		selected = id;
		const row = team.inspect(id);
		if (!row) continue;
		const result = await preview(ctx, {
			current: () => team.inspect(id),
			subscribe(refresh) {
				const off = team.subscribe(refresh);
				signal.addEventListener("abort", refresh, { once: true });
				return () => { off(); signal.removeEventListener("abort", refresh); };
			},
			message: row.parent ? undefined : {
				label: "Message " + plainLine(row.role),
				async send(message) { await team.request("send_message", { recipient: id, message }); },
			},
		});
		if (result === "close" || signal.aborted) return;
		if (result === "stop" && await ctx.ui.confirm(`Stop ${id}?`, "This also stops its descendants.")) await team.stop(id);
	}
}
