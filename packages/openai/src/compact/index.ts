import { randomUUID } from "node:crypto";
import { isWorker, type ProviderCapabilities } from "@nothankyouzzz/pi-contracts";
import {
	getLatestCompactionEntry, type CompactionEntry, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createHandoff, confirmHandoff, guardRequest } from "./handoff.ts";
import { record, type ChatModel } from "../routes.ts";
import { checkpoint, codex, CodexResponseError, insertCheckpoint, nativeCompact, portable, replay, type NativeState } from "./codex.ts";

const marker = "Native Codex checkpoint · ";

function readCheckpoint(entry: CompactionEntry | null) {
	if (!entry?.fromHook) return;
	const state = record(entry.details) ? entry.details.nativeCompact : undefined;
	const marked = entry.summary.startsWith(marker);
	if (!state && !marked) return;
	if (!marked || !record(state) || state.version !== 1 || state.provider !== "openai-codex" ||
		typeof state.model !== "string" || !state.model.startsWith("gpt-") || !checkpoint(state.item)) {
		throw new Error("Invalid native Codex checkpoint.");
	}
	const { id, encrypted_content } = state.item;
	const item = { type: "compaction" as const, encrypted_content, ...(typeof id === "string" && { id }) };
	const native: NativeState = { version: 1, provider: state.provider, model: state.model, item };
	return { entry, state: native };
}

// Input, context and final payload validation often inspect the same leaf.
// Cache only checkpoint selection; never cache a route or consent decision.
function checkpointReader(pi: ExtensionAPI) {
	let cached: { id: string; leaf: string | null; value: ReturnType<typeof readCheckpoint> } | undefined;
	const clear = () => { cached = undefined; };
	pi.on("session_tree", clear);
	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);
	return (ctx: ExtensionContext) => {
		const sm = ctx.sessionManager, id = sm.getSessionId(), leaf = sm.getLeafId();
		if (cached?.id === id && cached.leaf === leaf) return cached.value;
		const value = readCheckpoint(getLatestCompactionEntry(sm.getBranch()));
		cached = { id, leaf, value };
		return value;
	};
}

// Capture only the validated item, not the live session. Each follow-up must
// keep the context it started with, even if the parent branch has moved on.
export const prepareSideContext: NonNullable<ProviderCapabilities["prepareSideContext"]> = (entry, model) => {
	const current = readCheckpoint(entry);
	if (!current) return;
	const { state } = current;
	if (!codex(model, state)) {
		throw new Error(`Switch back to ${state.provider}/${state.model} or finish the context handoff first.`);
	}
	return (payload, target) => insertCheckpoint(payload, target, state);
};

export function registerCompaction(pi: ExtensionAPI) {
	const active = checkpointReader(pi);
	const handoff = createHandoff(pi, active);

	pi.registerMarkdownTransformer(text => text.startsWith(marker)
		? "Native Codex checkpoint · encrypted summary" : text, { messageTypes: ["summary"] });

	pi.on("session_before_compact", async (event, ctx) => {
		try {
			const current = active(ctx);
			const model = ctx.model;
			const { preparation, signal, customInstructions } = event;
			const { tokensBefore, firstKeptEntryId } = preparation;
			const guard = guardRequest(ctx);
			if (current) {
				if (current.entry.summary !== preparation.previousSummary) return { cancel: true };
				const pending = handoff.pending(current.entry.id, model);
				if (pending) return { compaction: pending };

				// Native V2 has no focus field. Both custom focus and model
				// handoff use a portable summary generated on the source route.
				const switching = !codex(model, current.state);
				if (switching && !handoff.approved(current.entry.id, model)) {
					if (event.reason !== "manual" || !await confirmHandoff(ctx, current.state)) return { cancel: true };
					guard();
				}
				if (switching || customInstructions) {
					const result = await portable(ctx, current.state, signal, event);
					guard();
					return { compaction: { ...result, firstKeptEntryId, tokensBefore } };
				}
			} else if (ctx.mode !== "tui" || isWorker() || customInstructions) {
				return;
			}

			if (!model || !codex(model)) return current ? { cancel: true } : undefined;
			const { state, usage } = await nativeCompact(ctx, model, event, current?.state);
			guard();
			return { compaction: {
				summary: marker + randomUUID(), firstKeptEntryId, tokensBefore, usage,
				details: { nativeCompact: state },
			} };
		} catch (error) {
			// Throwing from a hook allows Pi's default summarizer to continue.
			if (!event.signal.aborted) {
				const reason = error instanceof CodexResponseError ? error.message : "Codex compaction failed.";
				ctx.ui.notify(`${reason} History unchanged. Try /compact with a focus for a text summary.`, "warning");
			}
			return { cancel: true };
		}
	});

	pi.on("context", ({ messages }, ctx) => {
		try {
			const current = active(ctx);
			if (!current) return;
			const first = messages[0];
			if (first?.role === "compactionSummary" && first.summary === current.entry.summary) {
				const pending = handoff.pending(current.entry.id, ctx.model);
				if (pending) return { messages: [{ ...first, summary: pending.summary }, ...messages.slice(1)] };
				if (codex(ctx.model, current.state)) return;
			}
		} catch { /* malformed or unknown checkpoint */ }
		ctx.abort();
		ctx.ui.notify("Cannot replay the Codex checkpoint on this route. Request stopped.", "error");
	});

	// Fail closed after all other payload transforms, on the actual dispatch route.
	return (ctx: ExtensionContext, model: ChatModel, payload: unknown) => {
		const current = active(ctx);
		if (!current || handoff.pending(current.entry.id, model)) return payload;
		if (!codex(model, current.state)) throw new Error("Cannot replay the Codex checkpoint on this route.");
		return replay(payload, model, current.state, current.entry.summary);
	};
}
