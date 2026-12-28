import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { redactedLine } from "@nothankyouzzz/pi-kit/extension";
import { Type } from "typebox";
import { budget } from "./inspect.ts";

export const checkpointType = "pi-context:checkpoint";
const limits = { objective: 300, completed: 800, decisions: 500, workspace: 300, constraints: 400, next: 500 };
type Field = keyof typeof limits;
type Progress = Partial<Record<Field, string>> & { objective: string; next: string };
const field = (name: Field) => Type.Optional(Type.String({ minLength: 1, maxLength: limits[name] }));
export const checkpointInput = Type.Object({
	action: Type.Unsafe<"save" | "read">({ type: "string", enum: ["save", "read"] }),
	objective: field("objective"), completed: field("completed"), decisions: field("decisions"),
	workspace: field("workspace"), constraints: field("constraints"), next: field("next"),
}, { additionalProperties: false });

// Apply exactly the same projection to tool arguments and untrusted session data.
// Never copy messages, tool output, environment variables or arbitrary fields.
export function progress(data: unknown): Progress | undefined {
	if (!data || typeof data !== "object") return;
	const out: Partial<Record<Field, string>> = {};
	for (const key of Object.keys(limits) as Field[]) {
		const value = (data as Record<string, unknown>)[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || value.length > limits[key]) return;
		const text = redactedLine(value);
		if (!text || text.length > limits[key]) return;
		out[key] = text;
	}
	if (!out.objective || !out.next) return;
	return { ...out, objective: out.objective, next: out.next };
}

export function recall(branch: readonly SessionEntry[]) {
	let compacted = false, answered = false;
	for (let i = branch.length - 1; i >= 0; --i) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === checkpointType) {
			const data = entry.data as { version?: number; progress?: unknown } | undefined;
			const note = data?.version === 1 ? progress(data.progress) : undefined;
			return note ? { id: entry.id, note, restore: compacted && !answered, compacted } : undefined;
		}
		if (entry.type === "compaction") compacted = true;
		if (!compacted && entry.type === "message" && entry.message.role === "assistant" &&
			entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error") answered = true;
	}
	return;
}

// No message/tool inspection: the host supplies window usage and effective settings.
export function usage(pi: Pick<ExtensionAPI, "getSettings">, ctx: Pick<ExtensionContext, "getContextUsage" | "model">, pressure: "Adaptive" | "Earlier" | "Later" = "Adaptive") {
	const current = budget(ctx.getContextUsage(), ctx.model, pi.getSettings().compaction);
	const { limit, used, threshold, enabled } = current;
	// Scale against the usable part, not the advertised window. Round down
	// to whole tokens and emit only the highest crossed band.
	const safe = enabled === false ? limit : threshold;
	const critical = pressure === "Earlier" ? 0.90 : pressure === "Later" ? 0.98 : 0.95;
	const bands = safe !== null && safe > 0 ? {
		watch: Math.floor(safe * 0.74), checkpoint: Math.floor(safe * 0.845), critical: Math.floor(safe * critical),
	} : null;
	const level = bands === null || used === null ? 0
		: used >= bands.critical ? 3 : used >= bands.checkpoint ? 2 : used >= bands.watch ? 1 : 0;
	return {
		...current, percent: used !== null && limit ? Math.round(1000 * used / limit) / 10 : null,
		untilThreshold: threshold !== null && used !== null ? threshold - used : null,
		bands, level,
	};
}

export function reminder(u: ReturnType<typeof usage>, canSave: boolean) {
	const action = u.level === 1 || !canSave ? "Keep tool output focused."
		: "Save current progress and next steps with context_checkpoint before more lengthy work.";
	const headroom = u.untilThreshold === null ? `${u.free} tokens free` : `${u.untilThreshold} tokens to Pi's compaction threshold`;
	return `Context ${u.percent}% · ${headroom}. ${action}` +
		(u.level === 3 ? " Find a safe stopping point; don't interrupt active work." : "");
}
