import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readProfile, readers, writers } from "@nothankyouzzz/pi-workers/extension";
import { Value } from "typebox/value";
import { define, type Definition } from "./protocol.ts";
import { reviewers } from "./reviewers.ts";
import { verifier } from "./verifier.ts";

export interface Profile extends Definition {
	model?: string;
	tools?: string[];
}

const messengers = ["manage_subagents", "send_message"];
const delegates = ["define_subagent", "invoke_subagent"];
const mcpHelpers = ["codemode", "tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const isMcp = (tool: string) => /^mcp__\w+__\w+$/.test(tool) || mcpHelpers.includes(tool);

export const self: Profile = {
	name: "self", description: "General worker with the caller's active core tools", enable_write_tools: true,
	system_prompt: "Work on the assigned task and report the outcome, including any unresolved issues.",
};

async function loadProfile(path: string): Promise<Profile> {
	const { fields, instructions, tools, model, write } = await readProfile(path);
	const { name, description, enable_subagent_tools, enable_mcp_tools } = fields;
	const definition = { name, description, system_prompt: instructions, enable_write_tools: write, enable_subagent_tools, enable_mcp_tools };
	if (!Value.Check(define, definition) || name === self.name) throw new Error("Invalid or reserved agent definition");
	return { ...definition, model, tools };
}

/** Only the configured user directory. Never walk upwards from a working directory. */
export async function profiles(agentDir: string, warn: (message: string) => void) {
	const result = new Map<string, Profile>([self, verifier, ...reviewers].map(profile => [profile.name, profile]));
	const userDefined = new Set<string>();
	const dir = join(agentDir, "agents");
	const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
		if (error.code !== "ENOENT") warn(`Cannot read ${dir}: ${error.message}`);
		return [];
	});
	for (const file of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!file.isFile() || !file.name.endsWith(".md")) continue;
		const path = join(dir, file.name);
		try {
			const profile = await loadProfile(path);
			if (userDefined.has(profile.name)) throw new Error(`Duplicate agent ${profile.name}`);
			userDefined.add(profile.name);
			result.set(profile.name, profile);
		} catch (error) {
			warn(`Skipping ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return result;
}

export function availableTools(pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">) {
	const names = new Set(pi.getActiveTools());
	// Pi allows these tools to be called indirectly even when not declared to the model.
	if (names.has("codemode") || names.has("tool_search")) {
		for (const { name, exposure } of pi.getAllTools()) {
			if (isMcp(name) && (exposure === "codemode" || exposure === "deferred")) names.add(name);
		}
	}
	return names;
}

export function loadout(profile: Profile, available: Set<string>, canDelegate: boolean) {
	const core = profile.enable_write_tools ? [...readers, ...writers] : readers;
	const names: string[] = core.filter(name => available.has(name) && (!profile.tools || profile.tools.includes(name)));
	for (const tool of messengers) if (available.has(tool)) names.push(tool);
	if (canDelegate && profile.enable_subagent_tools) {
		for (const tool of delegates) if (available.has(tool)) names.push(tool);
	}
	const mcpNames = profile.enable_mcp_tools ? [...available].filter(isMcp) : [];
	const mcp = mcpNames.some(t => t.startsWith("mcp__") || t.includes("mcp_resource"));
	return { tools: mcp ? [...names, ...mcpNames] : names, mcp };
}
