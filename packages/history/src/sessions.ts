import { join } from "node:path";
import { customRoot, projectSessions } from "./scope.ts";
import type { ExtensionAPI, SessionInfo } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { defineShortcuts, showError, sessionGuard, cell, navStep, panel, plainLine, readJsonlRange, scanSessionHeaders, viewport } from "@nothankyouzzz/pi-kit/extension";
import { visibleMessage } from "./history.ts";
import {
	loadSessionPrefs, normalizeSessionName, saveSessionPrefs, validSessionId,
	type SessionPref, type SessionPrefs,
} from "./session-prefs.ts";
import { clipText, formatTime, sanitize, sanitizeLine } from "./text.ts";

export interface SessionPreviewMessage { role: "user" | "assistant"; text: string; truncated?: boolean }
export interface SessionsDeps {
	list(cwd: string, sessionDir?: string, signal?: AbortSignal): Promise<SessionInfo[]>;
	listAll(sessionDir?: string, signal?: AbortSignal): Promise<SessionInfo[]>;
	preview(path: string, signal?: AbortSignal): SessionPreviewMessage[] | Promise<SessionPreviewMessage[]>;
}

type SessionAction = { type: "switch"; session: SessionInfo } | { type: "rename"; session: SessionInfo };
type Filter = "all" | "pinned" | "archived";
type PrefChange = { pinned?: boolean; archived?: boolean; name?: string | null };
type Nav = "cancel" | "confirm" | "up" | "down" | "pageUp" | "pageDown";
const PREVIEW_MESSAGES = 5;
const PREVIEW_CHARS = 500;

const timeOf = (value: unknown) => value instanceof Date ? value.getTime() : typeof value === "number" ? value : 0;
const prefOf = (prefs: SessionPrefs, id: string): SessionPref => Object.hasOwn(prefs, id) ? prefs[id] : {};
const titleOf = (session: SessionInfo, prefs: SessionPrefs = {}) => {
	const preferred = prefOf(prefs, session.id).name || session.name?.trim() || session.firstMessage || "(no messages)";
	return clipText(plainLine(sanitizeLine(preferred)).trim() || "(no messages)", 120).text;
};
const nextFilter = (filter: Filter): Filter => filter === "all" ? "pinned" : filter === "pinned" ? "archived" : "all";
/** Only the first user message and display metadata are needed for listing.
 * Do not build or retain SessionManager.list's full transcript strings. */
export async function listSummaries(dir: string | undefined, cwd?: string, signal?: AbortSignal) {
	const result: SessionInfo[] = [];
	const limits = { maxBytes: 256 * 1024, maxLineBytes: 256 * 1024, signal };
	for await (const file of scanSessionHeaders(dir ?? join(getAgentDir(), "sessions"), { cwd, projectFolders: !dir, signal })) {
		const item: SessionInfo = { ...file, created: file.modified, firstMessage: "", allMessagesText: "", messageCount: 0 };
		function metadata(line: string, tail = false) {
			try {
				const e = JSON.parse(line);
				if (e?.type === "session_info") item.name = typeof e.name === "string" ? e.name.trim() : undefined;
				if (!tail && e?.type === "message") {
					item.messageCount++;
					if (!item.firstMessage && e.message?.role === "user") item.firstMessage = visibleMessage(e.message)?.text ?? "";
				}
			} catch { /* Skip malformed rows, never write back a repair. */ }
		}
		try {
			const head = await readJsonlRange(file.path, line => metadata(line), { ...limits, from: "head" });
			if (head.truncated) {
				item.messageCount = -1;
				await readJsonlRange(file.path, line => { if (line.includes("session_info")) metadata(line, true); }, limits);
			}
			if (!item.firstMessage) item.firstMessage = head.truncated ? file.id : "(no messages)";
			result.push(item);
		} catch { signal?.throwIfAborted(); }
	}
	return result;
}

/** Read only a bounded tail, walking parent links backwards so siblings never mix. */
export async function readVisiblePreview(path: string, limit = PREVIEW_MESSAGES, signal?: AbortSignal): Promise<SessionPreviewMessage[]> {
	const lines: string[] = [];
	await readJsonlRange(path, line => { lines.push(line); }, { maxBytes: 8 * 1024 * 1024, maxLineBytes: 8 * 1024 * 1024, signal });
	const messages: SessionPreviewMessage[] = [];
	let next: string | undefined;
	for (let i = lines.length - 1; i >= 0 && messages.length < limit; i--) {
		if (!lines[i].trim()) continue;
		let entry: { type?: unknown; id?: unknown; parentId?: unknown; message?: unknown };
		try { entry = JSON.parse(lines[i]); } catch { break; }
		if (!entry || entry.type === "session" || typeof entry.id !== "string") continue;
		if (next !== undefined && next !== entry.id) continue;
		const visible = entry.type === "message" && visibleMessage(entry.message);
		if (visible) {
			const part = clipText(visible.text, PREVIEW_CHARS);
			messages.push({ role: visible.role, text: part.text, ...(part.truncated ? { truncated: true } : {}) });
		}
		if (typeof entry.parentId !== "string") break;
		next = entry.parentId;
	}
	return messages.reverse();
}

const sessionKeys = defineShortcuts("sessions", "Sessions", {
	switch: ["Alt+S", "Switch session", "Ask for confirmation before opening the selected saved session."],
});

type PanelControls = {
	bindings: typeof sessionKeys.defaults;
	sessions: SessionInfo[]; allProjects: boolean; initialFilter: Filter; theme: Parameters<typeof panel>[0]["theme"];
	keys: Pick<KeybindingsManager, "matches">; height(): number; redraw(): void;
	prefs: SessionPrefs; setPref(id: string, change: PrefChange): boolean;
	preview: SessionsDeps["preview"]; done(action?: SessionAction): void;
};
function createPanel(controls: PanelControls) {
	const { sessions, allProjects, initialFilter, theme, keys, prefs, setPref, bindings } = controls;
	const input = new Input({ prompt: "Search ", placeholder: "Filter sessions by name or first message…",
		placeholderStyle: text => theme.fg("dim", text) });
	let filter: Filter = initialFilter;
	let preview: { session: SessionInfo; messages: SessionPreviewMessage[]; error?: string } | undefined;
	let reading: AbortController | undefined;
	let cache: { width: number; lines: string[] } | undefined;
	let selectedPath: string | undefined;
	let offset = 0, page = 1, selected = 0, closed = false, focused = false;

	const nav = (data: string): Nav | undefined => {
		for (const key of ["cancel", "confirm", "up", "down", "pageUp", "pageDown"] as const) if (keys.matches(data, `tui.select.${key}`)) return key;
		for (const key of ["up", "down", "pageUp", "pageDown"] as const) if (matchesKey(data, key)) return key;
	};
	const matching = () => {
		const query = sanitizeLine(input.getValue()).trim().toLowerCase();
		return sessions
			.filter(session => {
				const pref = prefOf(prefs, session.id);
				if (filter === "archived") return !!pref.archived;
				if (pref.archived) return false;
				return filter === "all" || !!pref.pinned;
			})
			.filter(session => !query || `${titleOf(session, prefs)} ${session.id} ${session.firstMessage}`.toLowerCase().includes(query))
			.map(session => ({ session, pin: !!prefOf(prefs, session.id).pinned }))
			.sort((a, b) => Number(b.pin) - Number(a.pin) || timeOf(b.session.modified) - timeOf(a.session.modified) || a.session.path.localeCompare(b.session.path))
			.map(item => item.session);
	};
	let visible = matching();
	const rebuild = (reset = true) => {
		visible = matching();
		if (reset) selected = 0;
		else {
			const found = selectedPath ? visible.findIndex(item => item.path === selectedPath) : -1;
			selected = found >= 0 ? found : Math.max(0, Math.min(selected, visible.length - 1));
		}
		selectedPath = visible[selected]?.path;
	};
	const finish = (action?: SessionAction) => { if (!closed) { closed = true; reading?.abort(); controls.done(action); } };
	const move = (delta: number) => {
		if (!visible.length) return;
		selected = Math.max(0, Math.min(visible.length - 1, selected + delta));
		selectedPath = visible[selected]?.path;
	};
	const leavePreview = () => { reading?.abort(); reading = undefined; preview = undefined; cache = undefined; offset = 0; input.focused = focused; controls.redraw(); };
	const openPreview = async () => {
		const session = visible[selected];
		if (!session) return;
		reading = new AbortController();
		const { signal } = reading;
		try {
			const result = controls.preview(session.path, signal);
			if (!Array.isArray(result)) { preview = { session, messages: [] }; controls.redraw(); }
			const loaded = Array.isArray(result) ? result : await result;
			if (closed || signal.aborted) return;
			const messages = loaded.slice(-PREVIEW_MESSAGES).map(message => {
				const clipped = clipText(sanitize(message.text), PREVIEW_CHARS);
				return { role: message.role, text: clipped.text, ...(message.truncated || clipped.truncated ? { truncated: true } : {}) };
			});
			preview = { session, messages };
		} catch {
			if (closed || signal.aborted) return;
			preview = { session, messages: [], error: "Preview unavailable." };
		}
		reading = undefined;
		cache = undefined; offset = 0; input.focused = false; controls.redraw();
	};
	const linesFor = (width: number) => {
		if (cache?.width === width) return cache.lines;
		const lines: string[] = [];
		if (reading) lines.push(theme.fg("dim", "Loading preview…"));
		else if (preview?.error) lines.push(theme.fg("error", preview.error));
		else if (!preview?.messages.length) lines.push(theme.fg("dim", "No visible user or assistant messages."));
		else for (const message of preview.messages) {
			lines.push(theme.fg(message.role === "user" ? "accent" : "success", message.role === "user" ? "User" : "Assistant") +
				(message.truncated ? theme.fg("muted", " · truncated") : ""));
			for (const line of wrapTextWithAnsi(message.text, Math.max(1, width - 2))) lines.push("  " + plainLine(line));
		}
		cache = { width, lines };
		return lines;
	};
	const row = (session: SessionInfo, active: boolean, inner: number) => {
		const pref = prefOf(prefs, session.id), pin = !!pref.pinned, archived = !!pref.archived;
		const title = titleOf(session, prefs);
		const meta = [archived ? "archived" : "", allProjects && session.cwd ? plainLine(sanitizeLine(session.cwd)) : "",
			session.messageCount < 0 ? "partial" : `${session.messageCount} msg`, formatTime(timeOf(session.modified))].filter(Boolean).join(" · ");
		const prefix = theme.fg(active ? "accent" : "dim", active ? "› " : "  ") + theme.fg(pin ? "accent" : "dim", pin ? "★ " : "  ");
		if (inner < 44) return prefix + theme.fg(active ? "accent" : "text", plainLine(clipText(title, Math.max(8, inner - 6)).text));
		const room = Math.max(10, inner - 6 - plainLine(meta).length - 2);
		return prefix + theme.fg(active ? "accent" : "text", cell(title, room)) + theme.fg("muted", "  " + meta);
	};
	const render = (width: number) => {
		const height = Math.max(1, Math.min(28, controls.height()));
		input.focused = focused && !preview;
		const framed = width >= 8, inner = framed ? Math.max(1, width - 4) : width;
		const capacity = Math.max(0, height - (framed ? 3 : 0));
		let body: string[], title: string, hint: string;
		if (preview) {
			const lines = linesFor(Math.max(1, inner));
			const range = viewport(lines.length, offset, Math.max(1, capacity));
			offset = range.start; page = Math.max(1, range.end - range.start);
			body = lines.slice(range.start, range.end);
			title = `Sessions · Preview · ${titleOf(preview.session, prefs)}${lines.length > page ? ` · ${range.start + 1}–${range.end}/${lines.length}` : ""}`;
			hint = `↑↓ scroll · Esc back · ${bindings.switch.label} switch`;
		} else {
			const listRows = Math.max(0, capacity - 2), range = viewport(visible.length, selected - Math.floor(listRows / 2), listRows);
			page = Math.max(1, listRows);
			body = [input.render(Math.max(1, inner))[0] ?? ""];
			const active = sessions.filter(session => !prefOf(prefs, session.id).archived);
			const pinnedCount = active.filter(session => !!prefOf(prefs, session.id).pinned).length;
			const archivedCount = sessions.length - active.length;
			body.push((filter === "all" ? theme.fg("accent", `[All ${active.length}]`) : theme.fg("muted", `All ${active.length}`)) +
				"  " + (filter === "pinned" ? theme.fg("accent", `[★ ${pinnedCount}]`) : theme.fg("muted", `★ ${pinnedCount}`)) +
				"  " + (filter === "archived" ? theme.fg("accent", `[Archived ${archivedCount}]`) : theme.fg("muted", `Archived ${archivedCount}`)));
			if (listRows) {
				if (!visible.length) {
					const empty = filter === "archived"
						? (archivedCount ? "No archived sessions match this search." : "No archived sessions.")
						: filter === "pinned"
							? (pinnedCount ? "No pinned sessions match this search." : "No pinned sessions.")
							: (sessions.length ? "No sessions match this search." : "No saved sessions for this project.");
					body.push(theme.fg("dim", empty));
				} else for (let i = range.start; i < range.end; i++) body.push(row(visible[i], i === selected, inner));
			}
			title = `Sessions${allProjects ? " · All projects" : ""} · ${visible.length}`;
			hint = inner >= 84 ? `↑↓ · Enter preview · ${bindings.switch.label} switch · ^P pin · ^A archive · ^R rename · Tab filter · Esc`
				: inner >= 48 ? "Enter view · ^P pin · ^A archive · ^R name · Tab"
					: inner >= 28 ? `↑↓ Enter ${bindings.switch.label} ^P ^A ^R Tab Esc` : `↑↓ ${bindings.switch.label} Tab Esc`;
		}
		return panel({ theme, width, title, body: body.slice(0, capacity), hint }).slice(0, height);
	};
	return {
		get focused() { return focused; },
		set focused(value: boolean) { focused = value; input.focused = value && !preview; },
		invalidate() { cache = undefined; input.invalidate(); },
		dispose() { closed = true; reading?.abort(); },
		close() { finish(undefined); },
		handleInput(data: string) {
			if (closed) return;
			if (matchesKey(data, "ctrl+c")) return finish(undefined);
			const key = nav(data);
			if (preview) {
				if (key === "cancel") return leavePreview();
				if (matchesKey(data, bindings.switch.key)) return finish({ type: "switch", session: preview.session });
				const step = navStep(key, page);
				if (step) { offset = Math.max(0, offset + step); controls.redraw(); }
				return;
			}
			if (key === "cancel") return finish(undefined);
			if (key === "confirm" || matchesKey(data, "enter")) return void openPreview();
			if (keys.matches(data, "tui.input.tab") || matchesKey(data, "tab")) {
				filter = nextFilter(filter); rebuild(true); return controls.redraw();
			}
			const selectedSession = visible[selected];
			if (matchesKey(data, "ctrl+p")) {
				if (!selectedSession) return;
				const pinned = !!prefOf(prefs, selectedSession.id).pinned;
				if (setPref(selectedSession.id, { pinned: !pinned })) { rebuild(false); controls.redraw(); }
				return;
			}
			if (matchesKey(data, "ctrl+a")) {
				if (!selectedSession) return;
				const archived = !!prefOf(prefs, selectedSession.id).archived;
				if (setPref(selectedSession.id, { archived: !archived })) { rebuild(false); controls.redraw(); }
				return;
			}
			if (matchesKey(data, "ctrl+r")) {
				if (selectedSession) finish({ type: "rename", session: selectedSession });
				return;
			}
			if (matchesKey(data, bindings.switch.key)) return selectedSession ? finish({ type: "switch", session: selectedSession }) : undefined;
			const step = navStep(key, page);
			if (step) { move(step); return controls.redraw(); }
			input.handleInput(data); rebuild(true); controls.redraw();
		},
		handleMouse(event: { type: string; wheelDelta?: number }) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			if (preview) offset = Math.max(0, offset + Math.trunc(event.wheelDelta));
			else move(Math.trunc(event.wheelDelta));
			controls.redraw();
			return { handled: true };
		},
		render,
	};
}

export function registerSessions(pi: ExtensionAPI, deps: SessionsDeps = {
	list: (cwd, sessionDir, signal) => listSummaries(sessionDir, cwd, signal),
	listAll: (sessionDir, signal) => listSummaries(sessionDir, undefined, signal),
	preview: (path, signal) => readVisiblePreview(path, PREVIEW_MESSAGES, signal),
}) {
	if (isWorker()) return;
	const bindings = sessionKeys.register(pi);
	let active: { close(): void } | undefined;
	const guard = sessionGuard(pi, () => { const panel = active; active = undefined; panel?.close(); });
	pi.registerCommand("sessions", {
		description: "Browse saved sessions for this project with preview, pins and archive (/sessions [all] [archived])",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			const options = ["all", "archived", "all archived", "archived all"];
			if (options.includes(value) && !prefix.endsWith(" ")) return null;
			const matches = options.filter(option => option.startsWith(prefix.toLowerCase()));
			return matches.length ? matches.map(option => ({ value: option, label: option })) : null;
		},
		async handler(args, ctx) {
			const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			const allProjects = tokens.includes("all");
			const archivedOnly = tokens.includes("archived");
			if (!tokens.every(token => token === "all" || token === "archived") || new Set(tokens).size !== tokens.length) {
				return void (ctx.hasUI && ctx.ui.notify("Usage: /sessions [all] [archived]", "warning"));
			}
			if (ctx.mode !== "tui" || !ctx.hasUI) return void (ctx.hasUI && ctx.ui.notify("/sessions requires interactive Pi.", "warning"));
			const stamp = guard(ctx);
			if (!stamp || stamp.signal?.aborted) return;
			const { signal, current: live } = stamp;
			let sessions: SessionInfo[];
			try {
				const listed = allProjects ? await deps.listAll(customRoot(ctx.sessionManager), stamp.ioSignal)
					: await deps.list(stamp.cwd, ctx.sessionManager.getSessionDir?.(), stamp.ioSignal);
				if (!live() || signal?.aborted) return;
				sessions = allProjects ? listed : projectSessions(listed, stamp.cwd);
			} catch (error) {
				if (!live() || signal?.aborted) return;
				return showError(ctx, { title: "Sessions", summary: "Could not list saved sessions.",
					recovery: "Check session folder access, then retry /sessions.", error });
			}
			let prefs: SessionPrefs = {};
			let writable = true;
			try { prefs = loadSessionPrefs(); }
			catch {
				writable = false;
				if (live()) ctx.ui.notify("Session preferences are unreadable; changes are disabled for this view.", "warning");
			}
			const applyPref = (id: string, change: PrefChange): boolean => {
				if (!live() || signal?.aborted) return false;
				if (!writable) { ctx.ui.notify("Session preferences are unreadable; no changes were saved.", "warning"); return false; }
				if (!validSessionId(id)) { ctx.ui.notify("This session has no stable id; changes were not saved.", "warning"); return false; }
				let latest: SessionPrefs;
				try { latest = loadSessionPrefs(); }
				catch { ctx.ui.notify("/sessions: could not reload session preferences; no changes were saved.", "error"); return false; }
				const candidate: SessionPrefs = { ...latest };
				const entry: SessionPref = { ...prefOf(latest, id) };
				if (change.pinned !== undefined) {
					if (change.pinned) entry.pinned = true; else delete entry.pinned;
				}
				if (change.archived !== undefined) {
					if (change.archived) entry.archived = true; else delete entry.archived;
				}
				try {
					if (change.name !== undefined) {
						if (change.name === null) delete entry.name;
						else entry.name = normalizeSessionName(change.name);
					}
				} catch (error) {
					ctx.ui.notify(`/sessions: ${plainLine(sanitizeLine(error instanceof Error ? error.message : "Invalid session name."))}`, "warning");
					return false;
				}
				if (Object.keys(entry).length) candidate[id] = entry; else delete candidate[id];
				try { saveSessionPrefs(candidate); }
				catch { ctx.ui.notify("/sessions: could not save session preferences.", "error"); return false; }
				for (const key of Object.keys(prefs)) delete prefs[key];
				Object.assign(prefs, candidate);
				return true;
			};
			let opened: { close(): void } | undefined;
			let action: SessionAction | undefined;
			try {
				action = await ctx.ui.custom<SessionAction | undefined>((tui, theme, keys, done) => {
					const component = createPanel({
						bindings: bindings(),
						sessions, allProjects, initialFilter: archivedOnly ? "archived" : "all", theme, keys,
						prefs, setPref: applyPref, preview: deps.preview,
						height: () => Math.max(1, tui.terminal.rows - 2), redraw: () => tui.requestRender(),
						done: value => { if (active === component) active = undefined; done(value); },
					});
					opened = component; active = component;
					return component;
				}, { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
			} finally { if (active === opened) active = undefined; }
			if (!live() || signal?.aborted) return;
			if (action?.type === "rename") {
				const current = prefOf(prefs, action.session.id).name;
				let answer: string | undefined;
				try { answer = await ctx.ui.input("Rename session · save empty to clear", current ?? "Display name", signal ? { signal } : undefined); }
				catch (error) { if (live() && !signal?.aborted) throw error; return; }
				if (answer === undefined || !live() || signal?.aborted) return;
				const name = answer.trim();
				if (!name) {
					if (applyPref(action.session.id, { name: null })) ctx.ui.notify("Session name cleared.", "info");
				} else if (applyPref(action.session.id, { name })) {
					ctx.ui.notify(`Session renamed to "${plainLine(sanitizeLine(name))}".`, "info");
				}
				return;
			}
			if (action?.type !== "switch") return;
			const session = action.session;
			const where = allProjects ? ` from project ${plainLine(sanitizeLine(session.cwd || "unknown"))}` : "";
			let confirmed = false;
			try {
				confirmed = await ctx.ui.confirm("Switch session?", `Switch to "${titleOf(session, prefs)}"${where}?\n${plainLine(sanitizeLine(session.path))}\nThis replaces the current session.`, signal ? { signal } : undefined);
			} catch (error) { if (live() && !signal?.aborted) throw error; return; }
			if (!confirmed || !live() || signal?.aborted) return;
			try { await ctx.switchSession(session.path); }
			catch (error) {
				if (live() && !signal?.aborted) ctx.ui.notify(`/sessions: ${plainLine(sanitizeLine(error instanceof Error ? error.message : "Switch failed."))}`, "error");
			}
		},
	});
}
