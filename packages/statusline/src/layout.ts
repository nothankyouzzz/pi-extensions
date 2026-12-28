import { statusline } from "@nothankyouzzz/pi-contracts/statusline";

export interface Line {
	left: string[];
	right: string[];
}

export interface Layout {
	lines: Line[];
	separator: string;
}

export interface Settings extends Layout {
	enabled: boolean;
	layouts: Record<string, Layout>;
}

export const LAYOUT_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

// Advertise optional components even when their publisher is absent or idle.
export const optional = {
	ttft: "First token", tps: "Tokens/sec", subagents: "Busy subagents", swarm: "Busy swarm workers",
	tasks: "Task progress", jobs: "Background jobs", goal: "Goal", plan: "Plan mode",
} as const;
export const labels = new Map(Object.entries({
	cwd: "Directory", git: "Git branch", session: "Session name",
	provider: "Provider", model: "Model", thinking: "Thinking", speed: "Speed tier",
	context: "Context", cache: "Cache hit", usage: "Quota or cost",
	quota: "Quota", cost: "Cost",
	input: "Input tokens", output: "Output tokens",
	...optional,
}));

export const presets: Record<string, Line[]> = {
	balanced: [
		{ left: ["cwd", "git", "session"], right: ["provider", "model", "thinking", "speed"] },
		{ left: ["context", "cache", "usage"], right: ["ttft", "tps"] },
	],
	minimal: [
		{ left: ["cwd", "git"], right: ["model", "context"] },
	],
	performance: [
		{ left: ["model", "thinking", "speed"], right: ["ttft", "tps"] },
		{ left: ["input", "output", "cache"], right: ["cost", "context"] },
	],
};

export const separator = " · ";

export function defaults(): Settings {
	return { enabled: true, lines: structuredClone(presets.balanced), separator, layouts: {} };
}

export function sides(layout: Layout) {
	return layout.lines.flatMap(line => [line.left, line.right]);
}

function parseLayout(raw: unknown, label: string): Layout {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label}: expected a JSON object.`);
	const extra = Object.keys(raw).find(key => !["lines", "separator"].includes(key));
	if (extra) throw new Error(`${label}: unknown setting: ${extra}.`);
	const { lines, separator: sep } = raw as { lines?: unknown; separator?: unknown };
	if (typeof sep !== "string" || sep.length > 16 || /[\x00-\x1f\x7f-\x9f]/.test(sep)) {
		throw new Error("separator must be a short, single-line string.");
	}
	if (!Array.isArray(lines) || lines.length < 1 || lines.length > 2) throw new Error("Expected one or two lines.");
	const seen = new Set<string>();
	const clean: Line[] = [];
	for (const line of lines) {
		if (!line || !Array.isArray(line.left) || !Array.isArray(line.right) || Object.keys(line).length !== 2) {
			throw new Error("Each line needs left and right arrays.");
		}
		for (const id of [...line.left, ...line.right]) {
			if (typeof id !== "string" || !statusline.isValidId(id)) throw new Error("Invalid component ID.");
			if (seen.has(id)) throw new Error(`Duplicate component: ${id}.`);
			seen.add(id);
		}
		clean.push({ left: [...line.left], right: [...line.right] });
	}
	return { lines: clean, separator: sep };
}

export function parseSettings(raw: unknown): Settings {
	if (raw === undefined) return defaults();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected a JSON object.");
	const extra = Object.keys(raw).find(key => !["enabled", "lines", "separator", "layouts"].includes(key));
	if (extra) throw new Error(`Unknown setting: ${extra}.`);
	const source = { ...defaults(), ...raw } as Settings;
	if (typeof source.enabled !== "boolean") throw new Error("enabled must be a boolean.");
	const current = parseLayout({ lines: source.lines, separator: source.separator }, "Statusline");
	const layouts: Record<string, Layout> = {};
	const rawLayouts = (raw as { layouts?: unknown }).layouts;
	if (rawLayouts !== undefined) {
		if (!rawLayouts || typeof rawLayouts !== "object" || Array.isArray(rawLayouts)) throw new Error("layouts must be an object.");
		for (const [name, value] of Object.entries(rawLayouts)) {
			if (!LAYOUT_NAME.test(name)) throw new Error(`Invalid layout name: ${name}.`);
			layouts[name] = parseLayout(value, `Layout "${name}"`);
		}
	}
	return { enabled: source.enabled, ...current, layouts };
}
