import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Keybinding } from "@earendil-works/pi-tui";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import type { Row } from "./panel.ts";

type Conflicts = Map<string, string>;
type TerminalKeys = Map<string, string>;
type Builtin = { id: string; label: string; keys: string[] };

function bindings(): Builtin[] {
	const manager = getKeybindings();
	return Object.entries(manager.getResolvedBindings()).flatMap(([id, value]) => {
		const keys = (Array.isArray(value) ? value : value ? [value] : []).map(key => key.toLowerCase());
		const label = manager.getDefinition(id as Keybinding)?.description ?? id;
		return keys.length ? [{ id, label, keys }] : [];
	});
}

// Only the default table receives normal keystrokes. Never execute, evaluate,
// log or persist the generated Lua (it may contain command arguments).
export function terminalKeys(lua: string): TerminalKeys {
	const start = /^\s*keys\s*=\s*\{\s*$/m.exec(lua);
	if (!start) throw new Error("Unrecognized WezTerm output");
	const table = lua.slice(start.index + start[0].length).split(/^\s*key_tables\s*=/m, 1)[0];
	const keys = new Map<string, string>();
	for (const match of table.matchAll(/^\s*\{\s*key\s*=\s*['"]([a-z]|F\d\d?)['"],\s*mods\s*=\s*['"](ALT|NONE)['"],\s*action\s*=\s*([^\n]*)/gm)) {
		const [, key, mods, action] = match;
		const direction = /ActivatePaneDirection\s*\(?['"](Left|Right|Up|Down)['"]/.exec(action)?.[1];
		if (mods === "ALT" && key.length === 1) keys.set("alt+" + key, direction ? "Pane " + direction : "Bound");
		if (mods === "NONE" && key.startsWith("F")) keys.set(key.toLowerCase(), "Bound");
	}
	return keys;
}

export function conflicts(row: Row, rows: Row[], builtin: Builtin[], terminal?: TerminalKeys): Conflicts {
	const blocked = new Map<string, string>();
	const scope = row.shortcut?.scope;
	if (!scope) return blocked;
	for (const binding of builtin) {
		const app = binding.id.startsWith("app.") && !/^app\.(tree|models|session)\./.test(binding.id);
		const edit = /^tui\.(editor|input)\./.test(binding.id);
		const select = binding.id.startsWith("tui.select.");
		if (scope === "Editor" ? app || edit : select || (edit && ["BTW", "History", "Sessions"].includes(scope))) {
			for (const key of binding.keys) blocked.set(key, "Pi: " + binding.label);
		}
	}
	for (const other of rows) {
		if (other.id !== row.id && other.shortcut?.scope === scope) blocked.set(other.value.toLowerCase(), other.label);
	}
	for (const [key, name] of terminal ?? []) blocked.set(key, "WezTerm: " + name);
	return blocked;
}

// Local navigation keys do not compete with editor or unrelated panel bindings.
const guides: Record<string, [string, string]> = {
	btw: ["Enter · Shift+Enter · Tab · Esc", "Send · newline · select answer · stop generation or discard. Run /btw to resume a hidden chat."],
	history: ["Tab · Enter · Ctrl+B · s", "Cycle filters · preview · bookmark. In preview, s selects lines with pi-actions."],
	sessions: ["Ctrl+P · Ctrl+A · Ctrl+R", "Pin · archive or restore · rename. Enter previews the selected session."],
	drafts: ["Space · Enter · Delete", "Preview · switch drafts · remove from stash."],
	tasks: ["a · f · Enter · s", "Show archive/current · filter · details · change status or reopen."],
	swarm: ["Tab · Enter · m · x · c", "Change view · inspect · message · stop worker · close team."],
	subagents: ["Enter · x · q", "Preview a worker · request stop · close the panel."],
	activity: ["Enter · f · Esc", "Inspect a supported item · filter by source · close."],
	jobs: ["Enter · s · Esc", "Open logs · request stop · go back."],
	context: ["Tab · 1–4 · c · Enter", "Change tab · jump to page · copy summary · open the selected source in Heaviest."],
	diff: ["Tab · Enter · [ ] · i · s", "Switch view · open patch · previous/next hunk · outline · select lines with pi-actions."],
	memory: ["Space · Enter · e · d", "Preview · use or approve · edit · delete or decline."],
	usage: ["t · Esc", "Toggle local trends when available · close."],
	prefs: ["Tab · Enter · Ctrl+R · Esc", "Change category · edit · reset selected option · clear search or exit."],
};

function guide(id: string, label: string, value: string, description: string): Row {
	return { id, key: id, label, value, description, source: "Reference", category: "shortcuts", reference: true, apply() {} };
}

export function shortcutPage() {
	let terminal: TerminalKeys | undefined;
	const wezterm = process.env.TERM_PROGRAM?.toLowerCase() === "wezterm" || !!process.env.WEZTERM_PANE;
	return (rows: Row[], pi: ExtensionAPI, live: () => boolean) => {
		const builtin = bindings();
		const editable = rows.filter(row => row.shortcut);
		for (const row of editable) {
			const { active, scope } = row.shortcut!;
			row.conflicts = conflicts(row, editable, builtin, terminal);
			const issue = row.conflicts.get(row.value.toLowerCase());
			const activation = active !== row.value ? `Active: ${active} until /reload. ` :
				scope === "Editor" ? "Editor changes need /reload. " : "";
			row.description = (issue ? "Conflict: " + issue + ". " : "") + activation + row.description;
		}
		if (wezterm) {
			const first = rows.findIndex(row => row.shortcut);
			rows.splice(first < 0 ? rows.length : first, 0, {
				id: "terminal.check", source: "WezTerm", category: "shortcuts", key: "check", label: "Check WezTerm bindings",
				value: terminal ? `${terminal.size} keys · refresh` : "Check ›",
				description: "Compare Alt letters and function keys with the default WezTerm table. No terminal configuration is changed.",
				confirm: () => "Run wezterm show-keys --lua locally? This loads your WezTerm configuration. Only matching shortcut names are kept until this menu closes.",
				async apply(_, ctx: ExtensionCommandContext) {
					if (!ctx.isProjectTrusted()) return ctx.ui.notify("Terminal checking requires a trusted project.", "warning");
					try {
						const { stdout } = await promisify(execFile)("wezterm", ["show-keys", "--lua"],
							{ cwd: homedir(), timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true });
						if (live() && ctx.isProjectTrusted()) terminal = terminalKeys(stdout);
					} catch {
						if (live()) ctx.ui.notify("WezTerm check unavailable. No settings changed.", "warning");
					}
				},
			});
		}
		for (const [key, detail] of terminal ?? []) {
			rows.push(guide("terminal." + key, "WezTerm · " + detail, key, "WezTerm handles this shortcut before Pi. Pick a different binding."));
		}
		const commands = new Set(pi.getCommands?.().map(command => command.name));
		for (const [name, [value, description]] of Object.entries(guides)) {
			if (commands.has(name)) rows.push(guide("guide." + name, "/" + name, value, description));
		}
		for (const binding of builtin) {
			const label = plainLine(binding.label);
			rows.push(guide("pi." + binding.id, "Pi · " + label, binding.keys.join(" / "), label + " · " + binding.id + " · See /hotkeys and keybindings.json."));
		}
	};
}
