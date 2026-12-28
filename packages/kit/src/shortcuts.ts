import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { choices, offerSettings } from "./settings.ts";

type Definition = readonly [key: string, action: string, help: string];
type BoundKey = { key: KeyId; label: string };
const palette = [
	...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", letter => "Alt+" + letter),
	...Array.from({ length: 12 }, (_, i) => "F" + (i + 1)),
];

function bind(label: string): BoundKey {
	// Never bind a plain printable character or a control sequence from disk.
	if (!palette.includes(label)) throw new Error("Unsupported shortcut.");
	return { key: label.toLowerCase() as KeyId, label };
}

// One source of truth for registration, key matching, hints and /prefs.
// Pi snapshots editor shortcuts at load time; overlays take a fresh snapshot on open.
export function defineShortcuts<K extends string>(id: string, scope: string, specs: Record<K, Definition>) {
	const keys = Object.keys(specs) as K[];
	const map = <T>(fn: (key: K) => T) => Object.fromEntries(keys.map(k => [k, fn(k)])) as Record<K, T>;
	const defaults = map(key => bind(specs[key][0]));
	function register(pi: Pick<ExtensionAPI, "events">, directory?: string) {
		const editor = scope === "Editor";
		const prefs = choices("keys-" + id, map(k => [specs[k][0], ...palette.filter(v => v !== specs[k][0])] as const), directory);
		function snapshot() {
			const values = keys.map(k => prefs.get(k));
			return new Set(values).size === keys.length ? map(k => bind(prefs.get(k))) : defaults;
		}
		const startup = snapshot();
		const current = () => editor ? startup : snapshot();
		offerSettings(pi, { id: "keys-" + id, category: "shortcuts", items: () => keys.map(k => {
			const [, action, help] = specs[k];
			const active = current()[k].label;
			const item = prefs.item(k, scope + " · " + action, help);
			return {
				...item, shortcut: { scope, active },
				apply(value, ctx) {
					if (keys.some(other => other !== k && prefs.get(other) === value)) throw new Error("Duplicate binding.");
					prefs.set(k, value);
					if (editor && active !== value) ctx.ui.notify("Saved. Run /reload when idle to activate editor shortcuts.", "info");
				},
			};
		}) });
		return current;
	}
	return { defaults, register };
}
