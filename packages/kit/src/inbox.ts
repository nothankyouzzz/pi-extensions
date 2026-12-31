import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

interface Delivery {
	customType: string;
	/** Jobs remain pending through a failed turn. Worker reports are consumed at turn_end. */
	idle: "next_prompt" | "wake";
	metadataOnlyOn?: string;
	overflow: (count: number) => string;
}

type Render = (ctx: ExtensionContext, metadataOnly: boolean) => string | undefined;

/** One instance per producer. Queue by stable key, materialize private output only
 * at delivery, and stop paying for boundary previews when the queue is empty. */
export function createInbox(pi: ExtensionAPI, policy: Delivery) {
	return deliveryQueue<Render>(pi, policy, (ctx, metadataOnly) => render => render(ctx, metadataOnly));
}

export function deliveryQueue<T>(pi: ExtensionAPI, policy: Delivery,
	prepare: (ctx: ExtensionContext, metadataOnly: boolean) => (item: T) => string | undefined) {
	const pending = new Map<string, { item: T; size: number }>();
	let omitted = 0;
	let bytes = 0;
	let release: (() => void) | undefined;

	function reset() {
		release?.();
		release = undefined;
		pending.clear();
		omitted = bytes = 0;
	}

	function drain(ctx: ExtensionContext, metadataOnly = false) {
		const render = prepare(ctx, metadataOnly);
		const lines: string[] = [];
		let used = 0;
		for (const { item } of pending.values()) {
			const text = render(item);
			if (!text) continue;
			used += Buffer.byteLength(text) + 2;
			if (used <= 128 * 1024 - 256) lines.push(text);
			else omitted++;
		}
		if (omitted) lines.push(policy.overflow(omitted));
		reset();
		return lines.join("\n\n");
	}

	const message = (content: string) => ({ customType: policy.customType, display: true, content });
	function wake(content: string) {
		if (content) pi.sendMessage(message(content), { triggerTurn: true, deliverAs: "steer" });
	}
	function boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) {
		if (ctx.signal?.aborted || event.outcome === "aborted") {
			if (policy.idle === "wake") reset();
			return;
		}
		if (event.outcome !== "completed" && policy.idle !== "wake") return;
		const content = drain(ctx);
		if (content) return {
			entries: [...event.entries, { type: "custom_message" as const, ...message(content) }],
			...(event.outcome === "completed" ? { continue: true } : {}),
		};
	}
	if (policy.idle === "next_prompt") pi.on("before_agent_start", (event, ctx) => {
		if ((!pending.size && !omitted) || ctx.signal?.aborted) return;
		const content = drain(ctx, event.messageType === "custom" && event.message.customType === policy.metadataOnlyOn);
		if (content) return { message: message(content) };
	});

	function enqueue(key: string, item: T, size = 0) {
		if (pending.has(key)) return;
		if (!release) {
			const turn = pi.on("turn_end", boundary);
			const end = policy.idle === "next_prompt" ? pi.on("agent_before_settle", boundary) : undefined;
			release = () => { turn?.(); end?.(); };
		}
		if (omitted || pending.size >= 64 || bytes + size > 128 * 1024 - 256) { omitted++; return; }
		bytes += size;
		pending.set(key, { item, size });
	}

	return {
		enqueue, reset, has: (key: string) => pending.has(key),
		keys: () => [...pending.keys()],
		get: (key: string) => pending.get(key)?.item,
		consume(key: string) {
			const stored = pending.get(key);
			if (!stored) return;
			pending.delete(key);
			bytes -= stored.size;
			if (!pending.size && !omitted) reset();
		},
		wake,
		settled(ctx: ExtensionContext, aborted: boolean) {
			if (policy.idle !== "wake") return;
			if (aborted) reset();
			else wake(drain(ctx));
		},
	};
}
