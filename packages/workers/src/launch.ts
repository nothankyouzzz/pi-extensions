import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readPreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { record } from "./types.js";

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

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isThinkingLevel(value: unknown): value is typeof thinkingLevels[number] {
	return thinkingLevels.some(level => level === value);
}

type Context = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels" | "thinkingLevel">;

function defaults(agentDir: string) {
	const path = join(agentDir, "workers.json");
	try {
		const value = readPreferencesFile(path);
		if (value === undefined) return;
		if (!record(value) || typeof value.defaultModel !== "string" || !/^[^\s\x00-\x1f]+$/.test(value.defaultModel)) {
			throw new Error("Expected a non-empty defaultModel.");
		}
		const unknown = Object.keys(value).find(key => key !== "defaultModel" && key !== "defaultThinkingLevel");
		if (unknown) throw new Error(`Unknown setting: ${unknown}`);
		const { defaultModel, defaultThinkingLevel } = value;
		if (defaultThinkingLevel !== undefined && !isThinkingLevel(defaultThinkingLevel)) {
			throw new Error("defaultThinkingLevel must be one of: " + thinkingLevels.join(", "));
		}
		return { defaultModel, defaultThinkingLevel };
	} catch (error) {
		throw new Error(`Check ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Read once per top-level launch. A malformed or unavailable budget choice must
 * not silently turn into a request on the coordinator's model. */
export function workerModel(ctx: Context, agentDir: string, requested?: string, template?: string) {
	const settings = requested === "inherit" ? undefined : defaults(agentDir);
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
