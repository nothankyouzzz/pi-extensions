import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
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
			if (quitPanel(data)) return close();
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

export async function show(team: Team, ctx: ExtensionCommandContext, inspect?: string) {
	const { signal } = team.lifetime;
	let selected: string | undefined;
	while (!signal.aborted) {
		const id = inspect ?? await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => roster(team, {
			theme, keys, render: () => tui.requestRender(), close: done, height: () => tui.terminal.rows - 2,
		}, selected), { overlay: true, overlayOptions: { width: 90, margin: 1 } });
		if (!id || signal.aborted) return;
		selected = id;
		const row = team.inspect(id);
		if (!row) continue;
		let activeId = id;
		const result = await preview(ctx, {
			current: () => signal.aborted ? undefined : team.inspect(activeId),
			subscribe(refresh) {
				const off = team.subscribe(refresh);
				const detach = team.content.watch(() => activeId, refresh);
				signal.addEventListener("abort", refresh, { once: true });
				return () => { off(); detach(); signal.removeEventListener("abort", refresh); };
			},
			identity: () => activeId,
			move(step) {
				if (signal.aborted) return false;
				const rows = team.rows();
				if (rows.length < 2) return false;
				const index = rows.findIndex(item => item.id === activeId);
				if (index < 0) return false;
				const next = rows[(index + step + rows.length) % rows.length];
				if (!next || next.id === activeId) return false;
				activeId = next.id;
				return true;
			},
			// Read on access so switching updates the label and keeps nested workers read-only.
			get message() {
				const recipient = activeId;
				if (signal.aborted) return undefined;
				const current = team.rows().find(item => item.id === recipient);
				if (!current || current.parent) return undefined;
				return {
					label: "Message " + plainLine(current.role),
					async send(message: string) {
						if (signal.aborted) throw new Error("Conversation closed.");
						const still = team.rows().find(item => item.id === recipient);
						if (!still || still.parent) throw new Error("Conversation closed.");
						await team.request("send_message", { recipient, message });
					},
				};
			},
		});
		const target = activeId;
		if (result === "close" || signal.aborted) return;
		if (result === "stop" && await ctx.ui.confirm(`Stop ${target}?`, "This also stops its descendants.")) await team.stop(target);
		if (inspect) return;
		selected = target;
	}
}
