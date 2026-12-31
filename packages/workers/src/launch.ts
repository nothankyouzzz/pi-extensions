import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerSettings } from "@nothankyouzzz/pi-kit/extension";
import type { WorkspaceMode } from "./workspace.ts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { isThinkingLevel, record, thinkingLevels } from "./types.ts";
export { isThinkingLevel } from "./types.ts";

const fullId = (model: { provider: string; id: string }) => model.provider + "/" + model.id;

export function available(ctx: Pick<ExtensionContext, "scopedModels" | "modelRegistry">) {
	return ctx.scopedModels.length ? ctx.scopedModels.map(s => fullId(s.model)) : ctx.modelRegistry.getAvailable().map(fullId);
}

/** A qualified ID is never reinterpreted as a bare ID on a different provider. */
export function resolveModelId(models: string[], requested?: string) {
	if (!requested) throw new Error("Specify a provider/model ID.");
	if (models.includes(requested)) return requested;
	const matches = requested.includes("/") ? [] : models.filter(id => id.slice(id.indexOf("/") + 1) === requested);
	if (matches.length === 1) return matches[0];
	throw new Error(`Model '${requested}' is ${matches.length ? "ambiguous" : "not available in this session"}. Choose an unambiguous provider/model ID.`);
}

type Context = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels" | "thinkingLevel">;

type Defaults = { defaultModel?: string; defaultThinkingLevel?: typeof thinkingLevels[number]; defaultWorkspace?: WorkspaceMode };
const spaces = ["inherit", "share", "branch"] as const;

function defaults(agentDir: string): Defaults | undefined {
	const path = join(agentDir, "workers.json");
	try {
		const value = readPreferencesFile(path);
		if (value === undefined) return;
		if (!record(value) || !Object.keys(value).length) throw new Error("Expected worker defaults.");
		const unknown = Object.keys(value).find(key => !["defaultModel", "defaultThinkingLevel", "defaultWorkspace"].includes(key));
		if (unknown) throw new Error(`Unknown setting: ${unknown}`);
		const { defaultModel, defaultThinkingLevel, defaultWorkspace } = value;
		if (defaultModel !== undefined && (typeof defaultModel !== "string" || !/^[^\s\x00-\x1f]+$/.test(defaultModel))) {
			throw new Error("Expected a non-empty defaultModel.");
		}
		if (defaultThinkingLevel !== undefined && !isThinkingLevel(defaultThinkingLevel)) {
			throw new Error("defaultThinkingLevel must be one of: " + thinkingLevels.join(", "));
		}
		if (defaultWorkspace !== undefined && !spaces.some(s => s === defaultWorkspace)) throw new Error("Unknown defaultWorkspace.");
		return value as Defaults;
	} catch (error) {
		throw new Error(`Check ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function workerWorkspace(agentDir: string) {
	return defaults(agentDir)?.defaultWorkspace ?? "inherit";
}

export function offerWorkerSettings(pi: ExtensionAPI, directory: () => string) {
	offerSettings(pi, { id: "workers", category: "workers", items(ctx) {
		const dir = directory(), file = join(dir, "workers.json");
		const current = defaults(dir) ?? {};
		const models = [...new Set(available(ctx))].sort();
		function item(key: keyof Defaults, label: string, description: string, fallback: string, values: readonly string[]) {
			return {
				key, label, description, fallback, values, value: current[key] ?? fallback,
				confirm: (value: string) => key === "defaultWorkspace"
					? value === "inherit" ? "New workers will share your working directory by default." : undefined
					: "This changes the model or reasoning budget of future delegated requests. Their cost may change.",
				apply(value: string) {
					if (!values.includes(value)) throw new Error("Unknown worker preference.");
					const next = defaults(dir) ?? {};
					if (next[key] !== current[key]) throw new Error("Worker preferences changed.");
					if (value === fallback) delete next[key];
					else Object.assign(next, { [key]: value });
					if (Object.keys(next).length) writePreferencesFile(file, next);
					else rmSync(file, { force: true });
				},
			};
		}
		return [
			item("defaultModel", "Worker model", "Shared by Subagent and Swarm. Template uses the profile model or inherits the coordinator.", "Template", ["Template", "inherit", ...models]),
			item("defaultThinkingLevel", "Worker thinking", "Default effort for new workers. Model scope pins take precedence.", "Automatic", ["Automatic", ...thinkingLevels]),
			item("defaultWorkspace", "Worker workspace", "Top-level launches only. Share copies tracked edits to a worktree; branch starts at HEAD.", "inherit", spaces),
		];
	} });
}

/** Read once per top-level launch. A malformed or unavailable budget choice must
 * not silently turn into a request on the coordinator's model. */
export function workerModel(ctx: Context, agentDir: string, requested?: string, template?: string) {
	return select(ctx, requested === "inherit" ? undefined : defaults(agentDir), requested, template);
}

/** Resolve the entire batch from one preference snapshot. Explicit inherit
 * bypasses model defaults, but does not bypass an omitted workspace. */
export function launchDefaults(ctx: Context, agentDir: string, requested?: string, template?: string, workspace?: WorkspaceMode) {
	const settings = requested === "inherit" && workspace ? undefined : defaults(agentDir);
	return { ...select(ctx, requested === "inherit" ? undefined : settings, requested, template),
		workspace: workspace ?? settings?.defaultWorkspace ?? "inherit" };
}

function select(ctx: Context, settings?: Defaults, requested?: string, template?: string) {
	const choice = requested ?? settings?.defaultModel ?? template ?? "inherit";
	const current = ctx.model && fullId(ctx.model);
	const model = choice === "inherit" ? current : resolveModelId(available(ctx), choice);
	if (!model) throw new Error("Select a model before delegating.");
	const pinned = ctx.scopedModels.find(s => fullId(s.model) === model)?.thinkingLevel;
	// An explicit inherit keeps the caller's effort too. Otherwise a level
	// pinned by the model scope takes precedence over the worker default.
	const inherited = model === current ? ctx.thinkingLevel : undefined;
	const thinking = requested === "inherit" ? inherited ?? pinned : pinned ?? settings?.defaultThinkingLevel ?? inherited;
	return { model, thinking };
}
