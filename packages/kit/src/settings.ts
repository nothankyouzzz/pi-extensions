import { onBranchChange } from "./session.ts";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import type { Category, OfferSettings, Setting, SettingsProvider } from "@nothankyouzzz/pi-contracts/settings";

// Scope discovery to the same categories as the menu. A single broadcast
// subscription per package would exceed Node’s listener budget at startup.
export const settingsCategories = ["context", "workers", "notifications", "ui", "shortcuts"] as const satisfies readonly Category[];
const channel = (category: Category) => "pi.settings.v1:" + category;

export function offerSettings(pi: Pick<ExtensionAPI, "events">, source: SettingsProvider) {
	if (isWorker()) return;
	return pi.events?.on?.(channel(source.category), receive => {
		if (typeof receive === "function") (receive as OfferSettings)(source);
	});
}

export function settingsProviders(pi: Pick<ExtensionAPI, "events">): SettingsProvider[] {
	const sources = new Map<string, SettingsProvider>();
	const collect: OfferSettings = source => {
		// Subagent and Swarm both provide the shared worker defaults.
		if (source && typeof source.items === "function" && !sources.has(source.id)) sources.set(source.id, source);
	};
	for (const category of settingsCategories) pi.events.emit(channel(category), collect);
	return [...sources.values()];
}

export const onOff = ["On", "Off"] as const;
export const offOn = ["Off", "On"] as const;

export function toggle(key: string, label: string, description: string, enabled: boolean, defaultOn: boolean,
	change: (enabled: boolean, ctx: Parameters<Setting["apply"]>[1]) => void | Promise<void>, confirm?: string): Setting {
	return {
		key, label, description, value: enabled ? "On" : "Off", values: onOff, fallback: defaultOn ? "On" : "Off",
		confirm: value => value === "On" ? confirm : undefined,
		apply: (value, ctx) => change(value === "On", ctx),
	};
}

/** Pi restores the tool list from both hot reload and transcript snapshots.
 * A marker can revoke a restored selection, never grant permission. */
export function sessionTool(pi: ExtensionAPI, name: string, label: string, access: string,
	register?: () => void, fromFlag?: () => boolean) {
	const marker = "pi-prefs:temporary-tool";
	let granted = false;
	function select(enabled: boolean) {
		const names = new Set(pi.getActiveTools());
		if (enabled === names.has(name)) return;
		if (enabled) names.add(name);
		else names.delete(name);
		pi.setActiveTools([...names]);
	}
	function revoke(ctx: ExtensionContext) {
		const restored = ctx?.sessionManager?.getBranch?.().some(e =>
			e.type === "custom" && e.customType === marker && e.data === name);
		if (restored && !fromFlag?.()) register?.(); // keep discoverable but inactive
		if (granted || (restored && !fromFlag?.())) select(false);
		granted = false;
	}
	pi.on("session_start", (_, ctx) => revoke(ctx));
	onBranchChange(pi, (_, ctx) => revoke(ctx));
	pi.on("session_shutdown", () => { if (granted) select(false); granted = false; });
	return (): Setting => ({
		requiresIdle: true,
		...toggle(name, label, access + " Current runtime only. Change when idle.", pi.getActiveTools().includes(name), false, enabled => {
			if (enabled) {
				pi.appendEntry(marker, name);
				register?.();
			}
			select(enabled);
			granted = enabled;
		}, access + " Enable " + name + " until branch change, reload or exit?"),
	});
}

// Closed sets of small profile choices. The first value is the default.
// Existing custom formats (layouts, workers, metrics) retain their own parsers.
export function choices<const T extends Record<string, readonly [string, ...string[]]>>(
	name: string, schema: T, directory = getAgentDir(),
) {
	const path = join(directory, name + ".json");
	type Key = keyof T & string;
	type Data = Partial<Record<Key, string>>;
	function read() {
		const raw = readPreferencesFile(path);
		if (raw === undefined) return {} as Data;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected an object");
		for (const [k, v] of Object.entries(raw)) {
			if (!Object.hasOwn(schema, k) || typeof v !== "string" || !schema[k].includes(v)) throw new Error("Invalid option");
		}
		return raw as Data;
	}
	let data: Data;
	let invalid = false;
	try { data = read(); }
	catch { data = {}; invalid = true; }
	function get<K extends Key>(key: K): T[K][number] {
		return data[key] ?? schema[key][0];
	}
	function set(key: Key, value: string) {
		if (!Object.hasOwn(schema, key) || !schema[key].includes(value)) throw new Error("Invalid preference value.");
		const latest = read();
		if (invalid || Object.keys(schema).some(k => latest[k as Key] !== data[k as Key])) {
			throw new Error("Preferences changed. Reload before editing.");
		}
		latest[key] = value;
		writePreferencesFile(path, latest);
		data = latest;
	}
	function item(key: Key, label: string, description: string, confirm?: Setting["confirm"], changed?: Setting["apply"]): Setting {
		if (invalid) throw new Error("Check " + name + ".json and reload.");
		return {
			key, label, description, values: schema[key], value: get(key), fallback: schema[key][0], confirm,
			apply(value, ctx) { set(key, value); return changed?.(value, ctx); },
		};
	}
	return { get, set, item };
}
