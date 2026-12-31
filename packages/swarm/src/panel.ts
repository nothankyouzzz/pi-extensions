import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine as clean, tabs, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { isBusy, preview, workerTone } from "@nothankyouzzz/pi-workers/extension";
import { coordinator, type Entry } from "./board.ts";
import type { Swarm } from "./swarm.ts";

type Action = { type: "kill" | "message" | "preview"; name: string } | { type: "close" };
interface View {
	swarm: Swarm;
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	done(action?: Action): void;
}

const labels = ["Roster", "Board", "Channels"];

function entryTitle(e: Entry) {
	return `${e.id} · #${e.channel} · @${e.author}`;
}

/** A live view. A scrolled board anchors by message ID rather than jumping on every post. */
export function dashboard(view: View, initialTab = 0, selected?: string) {
	const { swarm, theme, keys, redraw, done } = view;
	let tab = initialTab;
	let index = 0;
	let anchor: number | undefined;
	let detail = false;
	let scroll = 0;
	let length = 0;
	let page = 1;
	let name: string | undefined;
	const board = swarm.board;
	const unsubscribe = swarm.observe(() => swarm.board === board ? redraw() : done());

	function render(width: number) {
		const height = Math.max(1, Math.min(28, view.height()));
		const inner = Math.max(1, width - 4);
		page = Math.max(1, height - 4);
		const { title, workers } = swarm.status();
		if (selected) {
			index = Math.max(0, workers.findIndex(w => w.name === selected));
			selected = undefined;
		}
		const posts = swarm.board.history;
		const channels = swarm.board.list();
		length = [workers.length, posts.length, channels.length][tab];
		if (anchor !== undefined) index = swarm.board.latest - anchor;
		index = Math.max(0, Math.min(index, length - 1));
		name = tab === 0 ? workers[index]?.name : undefined;
		const post = (i: number) => posts[posts.length - i - 1];
		const active = workers.filter(w => isBusy(w.state)).length;
		const body = [tabs(theme, labels.map((label, i) => `${label} ${[workers.length, posts.length, channels.length][i]}`), tab)];
		let hint = `Tab view · ↑↓ move · Enter ${tab === 0 ? "preview" : "inspect"} · q exit`;
		if (detail && length) {
			let fields: string[];
			if (tab === 1) {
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
					const state = theme.fg(workerTone(w.state), cell(w.state, 10));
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
		if (name) hint = `m message · x stop · ${hint}`;
		hint = "c close team · " + hint;
		return panel({ theme, width, title: `${clean(title)} · ${active} active`, body, hint }).slice(0, height);
	}

	function handleInput(data: string) {
		const nav = navigation(data, keys);
		if (quitPanel(data)) return done();
		if (nav === "cancel") {
			if (!detail) return done();
			detail = false;
			scroll = 0;
		} else if (name && matchesKey(data, "x")) return done({ type: "kill", name });
		else if (name && matchesKey(data, "m")) return done({ type: "message", name });
		else if (matchesKey(data, "c")) return done({ type: "close" });
		else if (keys.matches(data, "tui.input.tab") || matchesKey(data, "shift+tab")) {
			tab = (tab + (matchesKey(data, "shift+tab") ? -1 : 1) + labels.length) % labels.length;
			detail = false;
			index = scroll = 0;
			anchor = undefined;
		} else if (nav === "confirm" && length) {
			if (name) return done({ type: "preview", name });
			detail = !detail;
			scroll = 0;
		} else {
			const delta = navStep(nav, page);
			if (detail) scroll = Math.max(0, scroll + delta);
			else index = Math.max(0, Math.min(length - 1, index + delta));
		}
		if (tab === 1) anchor = index || detail ? swarm.board.latest - index : undefined;
		redraw();
	}

	return { render, handleInput, invalidate() {}, dispose: unsubscribe };
}

// Swarm names can be reused after a kill. Track a per-instance identity so
// preview state and delayed confirmations cannot follow a replacement worker.
function workerIdentities(swarm: Swarm) {
	let serial = 0;
	const known = new Map<string, { id: string; token?: object }>();
	function sync() {
		const names = new Set(swarm.status().workers.map(worker => worker.name));
		for (const name of [...known.keys()]) if (!names.has(name)) known.delete(name);
		for (const name of names) {
			const previous = known.get(name);
			const token = swarm.inspect(name)?.transcript;
			if (previous && (!token || !previous.token || previous.token === token)) {
				if (!previous.token && token) previous.token = token;
				continue;
			}
			known.set(name, { id: `${name}#${++serial}`, token });
		}
	}
	return { sync, id: (name: string) => known.get(name)?.id };
}

export async function show(swarm: Swarm, ctx: ExtensionCommandContext, args: string, inspect?: string) {
	if (ctx.mode !== "tui") throw new Error("/swarm requires interactive Pi.");
	const board = swarm.board;
	const current = () => !swarm.disposed && swarm.board === board;
	const target = args.trim().toLowerCase();
	const tab = labels.findIndex(label => label.toLowerCase() === target);
	async function closeTeam() {
		const confirmed = await ctx.ui.confirm("Close this team?",
			"Stop all workers, release clean worktrees and clear the board and custom channels. Saved Pi sessions are unchanged.");
		if (confirmed && current()) await swarm.manage({ action: "close" });
	}
	if (target === "close") return closeTeam();
	const identities = workerIdentities(swarm);
	const unobserve = swarm.observe(() => identities.sync());
	identities.sync();
	try {
		let selected: string | undefined;
		while (current()) {
			let action: Action | undefined = inspect ? { type: "preview", name: inspect } : await ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => dashboard({
				swarm, theme, keys, done, height: () => tui.terminal.rows - 2, redraw: () => tui.requestRender(),
			}, selected ? 0 : Math.max(0, tab), selected), { overlay: true, overlayOptions: { width: 96, margin: 1 } });
			if (!action || !current()) return;
			if (action.type === "preview") {
				const name = action.name;
				let activeName = name;
				selected = name;
				identities.sync();
				const result = await preview(ctx, {
					current: () => current() ? swarm.inspect(activeName) : undefined,
					subscribe(callback) {
						const off = swarm.observe(callback);
						const detach = swarm.content.watch(() => activeName, callback);
						return () => { off(); detach(); };
					},
					identity: () => identities.id(activeName),
					allowCloseAll: true,
					move(step) {
						if (!current()) return false;
						const names = swarm.status().workers.filter(worker => swarm.inspect(worker.name)).map(worker => worker.name);
						if (names.length < 2) return false;
						const index = names.indexOf(activeName);
						if (index < 0) return false;
						const next = names[(index + step + names.length) % names.length];
						if (!next || next === activeName) return false;
						activeName = next;
						return true;
					},
					get message() {
						const recipient = activeName;
						if (!current() || !swarm.inspect(recipient)) return undefined;
						const expected = identities.id(recipient);
						return {
							label: `Public post to @${recipient}`,
							async send(text: string) {
								if (!current() || !expected || identities.id(recipient) !== expected) throw new Error("Recipient changed.");
								swarm.resume();
								await swarm.post(coordinator, { message: text, targets: [recipient] });
							},
						};
					},
				});
				selected = activeName;
				if (!current() || result === "close") return;
				if (result === "back") {
					if (inspect) return;
					continue;
				}
				action = result === "stop" ? { type: "kill", name: activeName } : { type: "close" };
			}
			if (action.type === "message") {
				identities.sync();
				const expected = identities.id(action.name);
				const message = await ctx.ui.input(`Public message for @${action.name}`, "Ask for a follow-up…");
				identities.sync();
				if (!message?.trim() || !current()) return;
				if (!expected || identities.id(action.name) !== expected || !swarm.inspect(action.name)) return;
				swarm.resume();
				const result = await swarm.post(coordinator, { message, targets: [action.name] });
				ctx.ui.notify(`Post ${result.id}${result.duplicate ? " (duplicate)" : ""}`, "info");
				return;
			}
			if (action.type === "close") return closeTeam();
			identities.sync();
			const expected = identities.id(action.name);
			const confirmed = await ctx.ui.confirm(`Stop @${action.name}?`,
				"Cancel active work and release clean worktrees. Board history stays available.");
			identities.sync();
			if (confirmed && current() && expected && identities.id(action.name) === expected && swarm.inspect(action.name)) {
				await swarm.manage({ action: "kill", name: action.name });
			}
			return;
		}
	} finally {
		unobserve();
	}
}
