import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Keep real tool names and selection intact. Unlike deferred exposure, a
 * hidden direct declaration cannot be called after its grant is removed. */
export function scriptGroup(pi: ExtensionAPI, names: readonly string[], hint: string) {
	const eligible = new Set(names);
	pi.on("before_agent_start", event => {
		const { selectedTools, sections } = event.systemPromptOptions;
		if (!selectedTools?.includes("codemode") || pi.getSettings?.().codemode?.mode === "only") return;
		const active = selectedTools.filter(name => eligible.has(name));
		if (!active.length) return;
		const line = `${hint} Codemode api(): ${active.join(", ")}.`;
		sections.script_tools = [sections.script_tools, line].filter(Boolean).join("\n");
	});
	const prepareLoadout: ToolDefinition["prepareLoadout"] = loadout => {
		if (!loadout.declared.some(t => t.name === "codemode")) return;
		return { hiddenDeclarations: loadout.callable.filter(t => eligible.has(t.name)).map(t => t.name) };
	};
	return { prepareLoadout };
}
