import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { record, route, type Target, type ChatModel as ModelRef } from "../routes.ts";
import { convertToLlm, generateSummaryWithUsage, type ExtensionContext, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

type Preparation = SessionBeforeCompactEvent["preparation"];
export type Checkpoint = { type: "compaction"; encrypted_content: string; id?: string };
export type NativeState = { version: 1; provider: "openai-codex"; model: string; item: Checkpoint };

export function codex(model: Target | undefined, owner?: NativeState): boolean {
	return !!model && route(model) === "codex" && model.id.startsWith("gpt-") &&
		(!owner || model.id === owner.model);
}

export function checkpoint(value: unknown): value is Checkpoint {
	return record(value) && value.type === "compaction" && typeof value.encrypted_content === "string" &&
		value.encrypted_content.length > 0;
}

function request(payload: unknown, model: Target, owner?: NativeState) {
	if (!codex(model, owner) || !record(payload) || payload.model !== model.id || !Array.isArray(payload.input)) {
		throw new Error("Unexpected Codex route or request format");
	}
	// Every entry point (foreground replay, side prompt, handoff and native
	// compaction) starts with Pi messages and inserts its own checkpoint once.
	if (payload.input.some(item => record(item) &&
		(item.type === "compaction" || item.type === "compaction_summary" || item.type === "compaction_trigger"))) {
		throw new Error("Unexpected existing Codex checkpoint or trigger");
	}
	return { ...payload, input: [...payload.input] };
}

// A side thread or portable summary starts with a new user prompt, not
// Pi's marker. Insert the checkpoint after the system setup, exactly once.
export function insertCheckpoint(payload: unknown, model: Target, state: NativeState) {
	const body = request(payload, model, state);
	const index = body.input.findIndex(item => record(item) && item.role === "user");
	if (index < 0) {
		throw new Error("Unexpected Codex checkpoint position");
	}
	body.input.splice(index, 0, state.item);
	return body;
}

// Replace exactly Pi's generated user message, not quoted markers in user input.
export function replay(payload: unknown, model: ModelRef, state: NativeState, summary: string) {
	const body = request(payload, model, state);
	const [message] = convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]);
	const content = message.content;
	const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : undefined;
	const index = body.input.findIndex(item => record(item) && item.role === "user");
	const parts = body.input[index]?.content;
	if (!text || parts?.length !== 1 || parts[0].text !== text) throw new Error("Missing Codex checkpoint marker");
	body.input[index] = state.item;
	return body;
}

export class CodexResponseError extends Error {
	constructor(status?: number) {
		super(status && status >= 400 ? `Codex returned HTTP ${status}.` : "Codex returned no usable checkpoint.");
	}
}

function history(prep: Preparation) {
	return [...prep.messagesToSummarize, ...prep.turnPrefixMessages];
}

// Codex CLI 0.179: compact_remote_v2_attempt.rs appends a transient trigger;
// compact_remote_v2.rs requires a completed stream and exactly one checkpoint.
export async function nativeCompact(ctx: ExtensionContext, model: ModelRef, event: SessionBeforeCompactEvent, previous?: NativeState) {
	const { preparation: prep, signal } = event;
	const messages = history(prep);
	if (prep.previousSummary) {
		messages.unshift({ role: "compactionSummary", summary: prep.previousSummary, timestamp: 0, tokensBefore: 0 });
	}
	const items: unknown[] = [];
	let completed = false;
	let triggered = false;
	let status: number | undefined;
	// Preserve Pi's effective system prompt and tool definitions. The cut itself
	// excludes system messages, just as Pi's own text summarizer does.
	const system = getCurrentSystemMessage(ctx.sessionManager.buildSessionProjection().messages.filter(m => m.role === "system"));
	const response = await ctx.modelRegistry.streamSimple(model, {
		systemPrompt: system ? undefined : ctx.getSystemPrompt(),
		messages: system ? [system, ...convertToLlm(messages)] : convertToLlm(messages),
	}, {
		signal, transport: "sse", cacheRetention: "none",
		reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
		onResponse(response) { status = response.status; },
		onPayload(payload, route) {
			const body = previous ? replay(payload, route, previous, prep.previousSummary!) : request(payload, route);
			body.input.push({ type: "compaction_trigger" });
			triggered = true;
			return body;
		},
		onProviderStreamEvent(data) {
			if (!record(data)) return;
			if (data.type === "response.output_item.done" && record(data.item)) {
				if (data.item.type === "compaction") items.push(data.item);
				if (data.item.type === "compaction_summary") items.push({ ...data.item, type: "compaction" });
			}
			if (data.type === "response.completed" || data.type === "response.done") {
				completed = record(data.response) && data.response.status === "completed";
			}
		},
	}).result();
	signal.throwIfAborted();
	if (!triggered || !completed || response.stopReason !== "stop" || items.length !== 1 || !checkpoint(items[0])) {
		throw new CodexResponseError(status);
	}
	const state: NativeState = { version: 1, provider: "openai-codex", model: model.id, item: items[0] };
	return { state, usage: response.usage };
}

// Pi serializes conversation text for summaries. Feed its summarizer the native
// item separately, just before that text. Never stringify it into the prompt.
export async function portable(ctx: ExtensionContext, state: NativeState, signal: AbortSignal, event?: SessionBeforeCompactEvent) {
	const owner = ctx.modelRegistry.find(state.provider, state.model);
	if (!owner || !codex(owner, state)) throw new Error("Original Codex model unavailable");
	let injected = false;
	let completed = false;
	const summary = await generateSummaryWithUsage(
		event ? history(event.preparation) : [], owner, undefined, undefined, undefined, signal,
		["Include the preceding Codex checkpoint in the summary.", event?.customInstructions].filter(Boolean).join("\n"),
		undefined, undefined,
		(_, context, options) => ctx.modelRegistry.streamSimple(owner, context, {
			...options, signal, transport: "sse",
			onProviderStreamEvent(data) {
				if (record(data) && (data.type === "response.completed" || data.type === "response.done")) {
					completed = record(data.response) && data.response.status === "completed";
				}
			},
			onPayload(payload, route) {
				const body = insertCheckpoint(payload, route, state);
				injected = true;
				return body;
			},
		}),
	);
	signal.throwIfAborted();
	if (!injected || !completed || !summary.text.trim()) throw new Error("Incomplete portable summary");
	return { summary: summary.text, usage: summary.usage };
}
