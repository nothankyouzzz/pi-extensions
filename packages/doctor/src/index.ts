import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Deliberately independent of the suite's shared packages. Doctor must be able
// to report their absence when a running Pi still has an older export map.
const namePattern = /^\/?[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,95}$/;
const maxNames = 12;
const usage = "Usage: /doctor [command or tool names] · e.g. /doctor /history context_search /metrics";
const parameters = Type.Object({
	names: Type.Optional(Type.Array(Type.String({ pattern: namePattern.source }), {
		maxItems: maxNames, description: "Exact tool or /command names to inspect, e.g. /history, context_search, /metrics or /skill:verify.",
	})),
}, { additionalProperties: false });

type Manager = ExtensionContext["sessionManager"];
type Snapshot = { id: string; names: Set<string>; missing?: string[] };
type Change = { lost: string[]; added: string[] };
const slot = Symbol.for("@nothankyouzzz/pi-doctor/reload/v1");
const shared = globalThis as typeof globalThis & { [slot]?: WeakMap<Manager, Snapshot> };
const pending = shared[slot] ??= new WeakMap<Manager, Snapshot>();

// Watch registrations, not the current selection. Plan mode, tool switches,
// MCP reconnects and skill/shortcut changes are not extension load failures.
function registrations(pi: ExtensionAPI) {
	const names = new Set<string>();
	for (const cmd of pi.getCommands()) {
		if (cmd.source === "extension" && cmd.sourceInfo.source !== "builtin" && namePattern.test(cmd.name)) {
			names.add("/" + cmd.name);
		}
	}
	for (const tool of pi.getAllTools()) {
		const source = tool.sourceInfo.source;
		if (source === "builtin" || source === "sdk" || (tool.namespace && !["workers", "workspace", "artifacts"].includes(tool.namespace.name)) || tool.name.startsWith("mcp__")) continue;
		if ((tool.exposure === "direct" || tool.exposure === "model-only") && namePattern.test(tool.name)) names.add(tool.name);
	}
	return names;
}

function difference(before: Set<string>, after: Set<string>) {
	return [...before].filter(name => !after.has(name)).sort();
}

function list(names: string[], limit = maxNames) {
	const shown = names.slice(0, limit);
	return shown.join(", ") + (names.length > shown.length ? ` (+${names.length - shown.length} more)` : "");
}

function report(pi: ExtensionAPI, last: Change | undefined, names: string[]) {
	const commands = new Map(pi.getCommands().map(c => ["/" + c.name, c.source]));
	const tools = new Map(pi.getAllTools().map(t => [t.name, t.exposure]));
	const active = new Set(pi.getActiveTools());
	const lines = [`Pi · ${active.size}/${tools.size} tools active · ${commands.size} slash entries (including skills and prompts)`];
	if (!last) lines.push("No reload comparison yet.");
	else {
		lines.push(`Reload check · ${last.lost.length} missing · ${last.added.length} added on last reload`);
		if (last.lost.length) lines.push("Missing: " + list(last.lost));
		if (last.added.length) lines.push("Added: " + list(last.added));
	}
	if (!names.length) lines.push(usage);
	for (const name of new Set(names)) {
		const command = name.startsWith("/") ? name : "/" + name;
		if (tools.has(name)) lines.push(`${name}: registered, ${active.has(name) ? "active" : "inactive"} (${tools.get(name)})`);
		if (commands.has(command)) lines.push(`${command}: registered (${commands.get(command)})`);
		if (!commands.has(command) && !tools.has(name)) lines.push(`${name}: not registered`);
	}
	return lines.join("\n");
}

export default function doctor(pi: ExtensionAPI) {
	if (process.env.PI_AGENT_ROLE === "worker" || process.env.PI_SUBAGENT_ID || process.env.PI_SWARM_MEMBER) return;
	let last: Change | undefined;

	pi.on("session_shutdown", (event, ctx) => {
		// Keep a bounded reminder even after another reload of the same broken setup.
		const missing = last?.lost.slice(0, 64) ?? [];
		last = undefined;
		const manager = ctx.sessionManager;
		pending.delete(manager);
		if (event.reason !== "reload" || ctx.mode !== "tui" || !ctx.hasUI) return;
		pending.set(manager, { id: manager.getSessionId(), names: registrations(pi), missing });
	});

	// Runs after all session_start handlers, including late tool registrations.
	pi.on("resources_discover", (event, ctx) => {
		const manager = ctx.sessionManager;
		const previous = pending.get(manager);
		pending.delete(manager);
		if (event.reason !== "reload" || !previous || ctx.mode !== "tui" || !ctx.hasUI || previous.id !== manager.getSessionId()) return;
		const current = registrations(pi);
		const lost = difference(previous.names, current);
		const unresolved = (previous.missing ?? []).filter(name => !current.has(name) && !previous.names.has(name));
		last = { lost: [...lost, ...unresolved], added: difference(current, previous.names) };
		if (!lost.length) return;
		const commands = lost.filter(name => name.startsWith("/"));
		const tools = lost.filter(name => !name.startsWith("/"));
		const summary = [list(commands, 3), list(tools, 3)].filter(Boolean).join(" · ");
		ctx.ui.notify(`Missing after /reload (${lost.length}): ${summary}. If unexpected, see [Extension issues] and /doctor. After dependency changes, restart Pi with pi -c.`, "warning");
	});

	pi.registerCommand("doctor", {
		description: "Inspect the last reload and current tool or command registrations · /doctor [names]",
		async handler(args, ctx) {
			const names = args.trim().split(/\s+/).filter(Boolean);
			const invalid = names.length > maxNames || names.some(name => !namePattern.test(name));
			const text = invalid ? usage : report(pi, last, names);
			if (ctx.hasUI) ctx.ui.notify(text, invalid ? "warning" : "info");
			else (ctx.mode === "print" && !invalid ? process.stdout : process.stderr).write(text + "\n");
		},
	});

	pi.on("before_agent_start", ({ systemPromptOptions: { selectedTools, sections } }) => {
		if (selectedTools.includes("codemode") && selectedTools.includes("pi_diagnostics")) {
			sections.diagnostics = "For reload or registration issues use codemode tools.pi_diagnostics({names}).";
		}
	});
	pi.registerTool({
		name: "pi_diagnostics", label: "Pi diagnostics", parameters,
		outputSchema: Type.Object({ report: Type.String(), missing: Type.Array(Type.String()), added: Type.Array(Type.String()) }),
		prepareLoadout: ({ declared }) => declared.some(t => t.name === "codemode") ? { hiddenDeclarations: ["pi_diagnostics"] } : undefined,
		promptSnippet: "Check missing tools or slash commands and compare Pi reloads",
		description: "Read the last Pi reload comparison and check which tools and slash commands are registered or active. Metadata only; does not run or enable tools.",
		annotations: { readOnlyHint: true, idempotentHint: true },
		async execute(_id, args) {
			const text = report(pi, last, args.names ?? []);
			return { content: [{ type: "text", text }], details: undefined,
				structuredContent: { report: text, missing: last?.lost ?? [], added: last?.added ?? [] } };
		},
	});
}
