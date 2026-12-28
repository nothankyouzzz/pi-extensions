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
}

// Advertise optional components even when their publisher is absent or idle.
export const optional = {
	ttft: "First token", tps: "Tokens/sec", subagents: "Busy subagents", swarm: "Busy swarm workers",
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
	return { enabled: true, lines: structuredClone(presets.balanced), separator };
}

export function sides(layout: Layout) {
	return layout.lines.flatMap(line => [line.left, line.right]);
}

export function parseSettings(raw: unknown): Settings {
	if (raw === undefined) return defaults();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected a JSON object.");
	const settings = { ...defaults(), ...raw };
	const extra = Object.keys(settings).find(key => !["enabled", "lines", "separator"].includes(key));
	if (extra) throw new Error(`Unknown setting: ${extra}.`);
	if (typeof settings.enabled !== "boolean") throw new Error("enabled must be a boolean.");
	if (typeof settings.separator !== "string" || settings.separator.length > 16 || /[\x00-\x1f\x7f-\x9f]/.test(settings.separator)) {
		throw new Error("separator must be a short, single-line string.");
	}
	const { lines } = settings;
	if (!Array.isArray(lines) || lines.length < 1 || lines.length > 2) throw new Error("Expected one or two lines.");
	const seen = new Set<string>();
	for (const line of lines) {
		if (!line || !Array.isArray(line.left) || !Array.isArray(line.right) || Object.keys(line).length !== 2) {
			throw new Error("Each line needs left and right arrays.");
		}
		for (const id of [...line.left, ...line.right]) {
			if (typeof id !== "string" || !statusline.isValidId(id)) throw new Error("Invalid component ID.");
			if (seen.has(id)) throw new Error(`Duplicate component: ${id}.`);
			seen.add(id);
		}
	}
	return settings;
}
