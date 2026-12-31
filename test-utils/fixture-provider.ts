/** Offline test provider. Only active in the throw-away Pi home set by scripts/exercise.mjs. */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
	const file = process.env.PI_TEST_LOG;
	if (!file) return;
	const kind = process.env.PI_TEAM_KIND ?? "host";
	const log = (event: string, extra = {}) => appendFileSync(file, JSON.stringify({
		event, pid: process.pid, kind, id: process.env.PI_TEAM_ID, ...extra,
	}) + "\n");
	pi.on("session_start", () => { log("start", { tools: pi.getActiveTools(), cwd: process.cwd() }); });
	pi.on("session_shutdown", () => { log("shutdown"); });
	// Hold a real host tool open until both reports have crossed IPC. This
	// distinguishes next-step delivery from a reply after the host stops.
	const marker = file + ".reports";
	let secondReport = false;
	pi.on("tool_result", async e => {
		if (kind === "subagent" && e.toolName === "send_message" && !secondReport && !e.isError) {
			writeFileSync(marker, "");
		}
		if (kind === "host" && e.toolName === "invoke_subagent" && e.input.prompt === "check-message" && !e.isError) {
			const deadline = Date.now() + 10000;
			while (!existsSync(marker) && Date.now() < deadline) await sleep(20);
			log("reports-ready", { ready: existsSync(marker) });
		}
		log("result", { tool: e.toolName, failed: e.isError, text: e.content.filter(p => p.type === "text").map(p => p.text).join("").slice(0, 2000) });
	});
	pi.registerProvider("fixture", {
		baseUrl: "https://fixture.invalid",
		api: "offline-fixture",
		apiKey: "test-only",
		models: ["one", "two"].map(id => ({
			id, name: "Fixture " + id, input: ["text"], reasoning: true, contextWindow: 128000, maxTokens: 2048,
			cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
		})),
		streamSimple(model, context) {
			const stream = createAssistantMessageEventStream();
			const last = context.messages.at(-1);
			const input = last?.role === "user" ? (typeof last.content === "string" ? last.content :
				last.content.filter(p => p.type === "text").map(p => p.text).join("")) : "";
			// Only the test driver can select a host call. Workers have fixed responses.
			let call: { name: string; args: ToolCall["arguments"] } | undefined;
			let verdict: string | undefined;
			if (kind === "host" && input.startsWith("test:")) call = JSON.parse(input.slice(5));
			else if (kind === "subagent" && input.includes("check-verifier")) {
				call = { name: "read", args: { path: "observed.txt" } };
			} else if (kind === "subagent" && last?.role === "toolResult" && last.toolName === "read") {
				verdict = last.isError ? "unavailable" : JSON.stringify(last.content).includes("port=2048") ? "pass" : "mismatch";
				log("check", { verdict });
			} else if (kind === "subagent" && input.includes("check-message")) {
				secondReport = true;
				call = { name: "send_message", args: { recipient: "parent", message: "delegated ping" } };
			} else if (secondReport && last?.role === "toolResult") {
				secondReport = false;
				call = { name: "send_message", args: { recipient: "parent", message: "second ping" } };
			} else if (kind === "subagent" && input.includes("check-nesting")) {
				call = { name: "invoke_subagent", args: { type_name: "self", role: "Leaf", prompt: "Report the result." } };
			} else if (kind === "swarm" && input.includes("check-board")) {
				call = { name: "swarm", args: { action: "task_claim", task: "Check package" } };
			} else if (kind === "swarm" && last?.role === "toolResult" && last.toolName === "swarm" && !last.isError) {
				const claimed = JSON.stringify(last.content).includes("in_progress");
				call = claimed ? { name: "swarm", args: { action: "task_complete", task: "Check package" } } : { name: "post_message", args: { message: "shared ping" } };
			}
			log("model", { model: model.id, thinking: pi.getThinkingLevel(), call: call?.name, offered: pi.getActiveTools(),
				declared: getCurrentTools(context.messages).map(t => t.name),
				scriptTools: getCurrentSystemMessage(context.messages)?.sections?.script_tools,
				saved: context.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("saved-only-marker")),
				priorTask: context.messages.slice(0, -1).some(m => m.role === "user" && JSON.stringify(m.content).includes("first-fork-task")),
				reports: input.includes("delegated ping") && input.includes("second ping") });
			const out: AssistantMessage = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [],
				stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
				usage: { input: 120, cacheRead: 880, cacheWrite: 0, output: 44, totalTokens: 1044,
					cost: { input: 0.001, cacheRead: 0.002, cacheWrite: 0, output: 0.007, total: 0.01 } },
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: out });
				if (call) {
					const toolCall = { type: "toolCall" as const, id: randomUUID(), name: call.name, arguments: call.args };
					out.content.push(toolCall);
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: out });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.args), partial: out });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: out });
				} else {
					const report = kind === "swarm" && last?.role === "toolResult" && last.toolName === "post_message";
					const text = report ? "Checks passed.\n" + "Detailed evidence. ".repeat(100) + "End of retained report."
						: verdict ?? `Done (${kind}/${model.id})`;
					out.content.push({ type: "text", text });
					stream.push({ type: "text_start", contentIndex: 0, partial: out });
					stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: out });
					stream.push({ type: "text_end", contentIndex: 0, content: text, partial: out });
				}
				stream.push({ type: "done", message: out, reason: call ? "toolUse" : "stop" });
				stream.end();
			});
			return stream;
		},
	});
}
