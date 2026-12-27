import { route, type Target } from "./routes.ts";

export type Speed = "standard" | "fast" | "ultrafast";
export type Tiers = Partial<Record<Exclude<Speed, "standard">, string>>;
export const labels = { standard: "Standard", fast: "Fast", ultrafast: "Ultrafast" };

// Only consulted before the first account catalog, or for API keys. Keep
// verified exceptions together: one row per model, no inference by prefix.
const priority = { fast: "priority" };
const fast = { fast: "fast" };
const ultra = { ultrafast: "ultrafast" };
const bootstrap: Record<string, { codex: Tiers; api?: Tiers }> = {
	"gpt-6.3-astra": { codex: priority, api: fast },
	"gpt-6.2-astra": { codex: priority, api: { ...fast, ...ultra } },
	"gpt-6.2-sol": { codex: { ...priority, ...ultra }, api: { ...fast, ...ultra } },
	"gpt-6.1-sol": { codex: priority, api: ultra },
	"gpt-6-astra": { codex: priority, api: ultra },
	"gpt-6.1-terra": { codex: priority },
	"gpt-6-sol": { codex: priority },
	"gpt-6-luna": { codex: priority },
	"gpt-5.6-sol": { codex: priority },
	"gpt-5.6-terra": { codex: priority },
	"gpt-5.6-luna": { codex: priority },
};

export function tiers(model: Target, advertised?: ReadonlySet<string>, subscription = false): Tiers {
	const source = route(model);
	if (!source) return {};
	if (source === "openai" && !subscription) return bootstrap[model.id]?.api ?? {};
	if (!advertised) return source === "codex" ? bootstrap[model.id]?.codex ?? {} : {};

	// An explicit empty list (including a hidden model) disables acceleration.
	const result: Tiers = {};
	if (advertised.has("priority")) result.fast = "priority";
	else if (advertised.has("fast")) result.fast = "fast";
	if (advertised.has("ultrafast")) result.ultrafast = "ultrafast";
	return result;
}
