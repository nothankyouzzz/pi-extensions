import { stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, panel, singleLine, tabs, viewport } from "@nothankyouzzz/pi-kit/ui";
import { coordinator, type Entry } from "./board.ts";
import type { Swarm } from "./swarm.ts";

type Action = { type: "kill" | "message"; name: string } | { type: "close" };
interface View {
	swarm: Swarm;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	done(action?: Action): void;
}

const clean = (text: string) => singleLine(stripVTControlCharacters(text));
const labels = ["Roster", "Board", "Channels"];

function entryTitle(e: Entry) {
	return `${e.id} · #${e.channel} · @${e.author}`;
}

/** A live view. A scrolled board anchors by message ID rather than jumping on every post. */
export function dashboard(view: View, initialTab = 0) {
	const { swarm, theme, keys, redraw, done } = view;
	let tab = initialTab;
	let index = 0;
	let anchor: number | undefined;
	let detail = false;
	let scroll = 0;
	let length = 0;
	let page = 1;
	let name: string | undefined;
	const unsubscribe = swarm.observe(redraw);

	function render(width: number) {
		const height = Math.max(1, Math.min(28, view.height()));
		const inner = Math.max(1, width - 4);
		page = Math.max(1, height - 4);
		const { title, workers } = swarm.status();
		const posts = swarm.board.history;
		const channels = swarm.board.list();
		length = [workers.length, posts.length, channels.length][tab];
		if (anchor !== undefined) index = swarm.board.latest - anchor;
		index = Math.max(0, Math.min(index, length - 1));
		name = tab === 0 ? workers[index]?.name : undefined;
		const post = (i: number) => posts[posts.length - i - 1];
		const active = workers.filter(w => w.state === "working" || w.state === "starting").length;
		const body = [tabs(theme, labels.map((label, i) => `${label} ${[workers.length, posts.length, channels.length][i]}`), tab)];
		let hint = "Tab view · ↑↓ move · Enter inspect · q exit";
		if (detail && length) {
			let fields: string[];
			if (name) {
				const w = swarm.inspect(name)!;
				fields = [
					`@${w.name}  ·  ${w.state}  ·  ${w.model}`, w.title ?? "", w.cwd ?? "", w.branch ?? "",
					w.channels.map(c => `#${c}`).join("  "), "", "Assignment", w.brief,
					"", "Activity", ...w.events.slice(-8), "", "Latest response", w.text || w.result || "—",
				];
			} else if (tab === 1) {
				const e = post(index);
				fields = [entryTitle(e), `${e.kind}  ${e.targets.map(t => `→ @${t}`).join(" ")}`, "", e.message];
			} else {
				const c = channels[index];
				fields = [`#${c.channel} · ${c.archived ? "archived" : "open"}`, c.topic, "", "Subscribers",
					c.subscribers.join(", ") || "None", "", c.summary ?? ""];
			}
			const lines = fields.flatMap(f => f.split("\n").flatMap(s => wrapTextWithAnsi(clean(s) || " ", Math.max(3, inner))));
			const range = viewport(lines.length, scroll, page);
			scroll = range.start;
			body.push(...lines.slice(range.start, range.end));
			hint = `↑↓ scroll  ${range.end}/${lines.length} · Esc back`;
		} else {
			const range = viewport(length, index - Math.floor(page / 2), page);
			for (let i = range.start; i < range.end; i++) {
				const w = workers[i];
				const c = channels[i];
				const e = post(i);
				let line: string;
				if (tab === 0) {
					const tone = w.state === "failed" ? "error" : w.state === "idle" ? "success" : "warning";
					const state = theme.fg(tone, cell(w.state, 10));
					const summary = w.title || w.result || w.model;
					line = `${cell(`@${w.name}`, Math.max(6, Math.min(24, Math.floor(inner / 3))))} ${state}${w.pending ? `+${w.pending} ` : ""}${clean(summary)}`;
				} else if (tab === 1) {
					line = `${theme.fg(e.kind === "failure" ? "error" : "muted", entryTitle(e))}  ${clean(e.message)}`;
				} else {
					line = `#${c.channel}  ${c.archived ? "archived" : `${c.subscribers.length} subscribed`}  ${clean(c.topic)}`;
				}
				body.push((i === index ? theme.fg("accent", "› ") : "  ") + line);
			}
			if (!length) body.push(theme.fg("dim", tab === 0 ? "No workers. Ask Pi to add one." : "No posts yet."));
		}
		if (name) hint = `m message · x stop · c close all · ${hint}`;
		return panel({ theme, width, title: `${clean(title)} · ${active} active`, body, hint }).slice(0, height);
	}

	function handleInput(data: string) {
		const nav = navigation(data, keys);
		if (matchesKey(data, "q") || matchesKey(data, "ctrl+c")) return done();
		if (nav === "cancel") {
			if (!detail) return done();
			detail = false;
			scroll = 0;
		} else if (name && matchesKey(data, "x")) return done({ type: "kill", name });
		else if (name && matchesKey(data, "m")) return done({ type: "message", name });
		else if (name && matchesKey(data, "c")) return done({ type: "close" });
		else if (keys.matches(data, "tui.input.tab") || matchesKey(data, "shift+tab")) {
			tab = (tab + (matchesKey(data, "shift+tab") ? -1 : 1) + labels.length) % labels.length;
			detail = false;
			index = scroll = 0;
			anchor = undefined;
		} else if (nav === "confirm" && length) {
			detail = !detail;
			scroll = 0;
		} else {
			const delta = nav === "up" ? -1 : nav === "down" ? 1 : nav === "pageUp" ? -page : nav === "pageDown" ? page : 0;
			if (detail) scroll = Math.max(0, scroll + delta);
			else index = Math.max(0, Math.min(length - 1, index + delta));
		}
		if (tab === 1) anchor = index || detail ? swarm.board.latest - index : undefined;
		redraw();
	}

	return { render, handleInput, invalidate() {}, dispose: unsubscribe };
}

export async function show(swarm: Swarm, ctx: ExtensionCommandContext, args: string) {
	if (ctx.mode !== "tui") throw new Error("/swarm requires interactive Pi.");
	const tab = labels.findIndex(label => label.toLowerCase() === args.trim().toLowerCase());
	const action = await ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => dashboard({
		swarm, theme, keys, done, height: () => tui.terminal.rows - 2, redraw: () => tui.requestRender(),
	}, Math.max(0, tab)), { overlay: true, overlayOptions: { width: 96, margin: 1 } });
	if (!action) return;
	if (action.type === "message") {
		const message = await ctx.ui.input(`Public message for @${action.name}`, "Ask for a follow-up…");
		if (!message?.trim()) return;
		swarm.resume();
		const result = await swarm.post(coordinator, { message, targets: [action.name] });
		ctx.ui.notify(`Post ${result.id}${result.duplicate ? " (duplicate)" : ""}`, "info");
		return;
	}
	const target = action.type === "close" ? "all workers" : `@${action.name}`;
	if (await ctx.ui.confirm(`Stop ${target}?`, "Cancel active work and release clean worktrees. Board history stays available.")) {
		await swarm.manage(action.type === "close" ? { action: "close" } : { action: "kill", name: action.name });
	}
}
