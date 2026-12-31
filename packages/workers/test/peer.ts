// Standalone JSONL peer, not a mock of WorkerPool. Only receives synthetic
// inputs in an empty scratch directory. The IPC channel is separate from stdio.
import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { capabilities } from "@nothankyouzzz/pi-contracts";
import { bindWorkerScope } from "../dist/binding.js";
import { callHost } from "../dist/index.js";

if (process.env.SCENARIO === "speed") {
	const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	bindWorkerScope({ on: hooks.set.bind(hooks) } as unknown as ExtensionAPI, "subagent");
	const getSpeed = () => ({ selected: process.env.PI_WORKER_SPEED, available: ["standard", "fast"] });
	await hooks.get("resources_discover")?.({}, {
		model: { provider: "stub" }, modelRegistry: { getRegisteredNativeProvider: () => ({ [capabilities]: { getSpeed } }) },
	});
}
const args = process.argv.slice(2);
const flag = (key: string) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const sessionFile = flag("--session") ?? join(process.cwd(), `${process.pid}.jsonl`);
const model = flag("--model") ?? "stub/default";
const systemFile = flag("--append-system-prompt");
const system = systemFile && readFileSync(systemFile, "utf8");
const mode = systemFile && (statSync(systemFile).mode & 0o777);
const listeners = () => [process.listenerCount("message"), process.listenerCount("disconnect")];
const baseline = listeners();
const emit = (obj: object) => process.stdout.write(JSON.stringify(obj) + "\r\n");
const settle = (aborted = false) => emit({ type: "agent_settled", aborted });

function assistant(text: string, stopReason = "stop") {
	emit({ type: "message_end", message: {
		role: "assistant", content: [{ type: "thinking", thinking: "sensitive" }, { type: "text", text },
			{ type: "toolCall", arguments: { secret: "sensitive" } }], stopReason, errorMessage: "sensitive",
	} });
}

let busy = false;
interface Command {
	id: string;
	type: string;
	message: string;
	streamingBehavior?: string;
	provider?: string;
	modelId?: string;
	cancelled?: boolean;
}

async function command({ id, type, message, streamingBehavior, provider, modelId, cancelled }: Command) {
	const respond = (data?: object) => emit({ type: "response", command: type, id, success: true, data });
	const fail = () => emit({ type: "response", command: type, id, success: false, error: "sensitive" });
	if (type === "get_state") {
		if (process.env.SCENARIO === "no-start") return;
		if (process.env.SCENARIO === "startup-error") process.exit(17);
		if (process.env.SCENARIO === "inspect") {
			await callHost("inspect", { args, systemFile, system, mode, cwd: process.cwd(),
				role: process.env.PI_AGENT_ROLE, kind: process.env.PI_TEAM_KIND, id: process.env.PI_TEAM_ID, speed: process.env.PI_WORKER_SPEED });
		}
		const [provider, ...path] = model.split("/");
		return respond({ sessionFile, thinkingLevel: process.env.SCENARIO === "clamped" ? "off" : flag("--thinking"),
			model: { provider, id: process.env.SCENARIO === "fuzzy" ? "other" : path.join("/") } });
	}
	if (type === "set_model") {
		if (modelId === "refuse") return fail();
		await callHost("model", { provider, modelId });
		return respond({ provider, id: modelId });
	}
	if (type === "extension_ui_response") {
		assistant(id === "question" && cancelled === true ? "declined" : "wrong");
		return settle();
	}
	if (type !== "prompt" || !message.startsWith("Worker instruction:\n")) return fail();
	const task = message.slice("Worker instruction:\n".length);
	if (task === "refuse" || (busy && streamingBehavior !== (task === "report" ? "steer" : "followUp"))) return fail();
	if (task === "handled") return respond({ disposition: "handled" });
	if (task === "silence") return callHost("waiting", {});
	if (task === "early") {
		emit({ type: "agent_start" });
		assistant("instant");
		settle();
		return respond({ disposition: "started" });
	}
	if (task === "late-ack") {
		emit({ type: "agent_start" });
		emit({ type: "message_start", message: { role: "assistant" } });
		emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
		respond({ disposition: "started" });
		await callHost("gate", {});
		assistant("complete");
		return settle();
	}
	if (task === "stream") {
		process.stderr.write("sensitive");
		process.stdout.write("oops\n\nnull\r\n[1]\n{\n");
		emit({ type: "response", command: "prompt", id: "unknown", success: false });
		emit({ type: "response", command: "set_model", id, success: false });
		emit({ type: "response", command: "prompt", id, success: "false" });
		emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "sensitive" } });
		emit({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "sensitive" }] } });
		emit({ type: "message_end", message: { role: "assistant", content: {} } });
	}
	respond({ disposition: busy ? "queued" : "started" });
	emit({ type: "agent_start" });
	if (task === "hold") {
		busy = true;
		return;
	}
	busy = false;
	switch (task) {
		case "crash": process.exit(23);
		case "stop": {
			assistant("done");
			settle();
			return process.stdout.write("\n", () => process.exit(0));
		}
		case "background": {
			const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { stdio: ["ignore", "inherit", "ignore"] });
			child.unref();
			break;
		}
		case "stubborn":
			process.on("SIGTERM", () => {});
			setInterval(() => {}, 30_000);
			return;
		case "dialog":
			emit({ type: "extension_ui_request", id: "notice", method: "notify" });
			return emit({ type: "extension_ui_request", id: "question", method: "confirm" });
		case "preview": {
			emit({ type: "message_end", message: { role: "user", content: "Worker instruction:\nCheck the project" } });
			emit({ type: "message_start", message: { role: "assistant" } });
			emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hidden" } });
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "live" } });
			assistant("Checking");
			const tool = { toolName: "read", toolCallId: "call" };
			emit({ type: "tool_execution_start", ...tool, args: { path: "README.md", token: "hidden" } });
			emit({ type: "tool_execution_update", ...tool, partialResult: { content: [{ type: "text", text: "partial" }] } });
			emit({ type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: "tool output" }] } });
			assistant("Verified");
			break;
		}
		case "stream": {
			assistant("retry", "error");
			emit({ type: "agent_end", messages: [], willRetry: true });
			emit({ type: "auto_retry_start", errorMessage: "sensitive" });
			emit({ type: "agent_start" });
			emit({ type: "tool_execution_start", toolName: "read", args: { input: "sensitive" } });
			emit({ type: "tool_execution_end", toolName: "read", result: { output: "sensitive" } });
			emit({ type: "message_start", message: { role: "assistant" } });
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
			await callHost("gate", {});
			const bytes = Buffer.from(JSON.stringify({ type: "message_end", message: { role: "assistant",
				content: [{ type: "text", text: "A\u2028B\u2029C🥝" }] } }) + "\r\n");
			const split = bytes.indexOf("🥝") + 1;
			process.stdout.write(bytes.subarray(0, split));
			await new Promise(resolve => setImmediate(resolve));
			process.stdout.write(bytes.subarray(split));
			break;
		}
		case "ipc": {
			const batched = await Promise.all([callHost("slow", { from: "impostor" }), callHost("fast", 123)]);
			const rejected = await callHost("denied", {}).catch((error: Error) => error.message);
			const ctrl = new AbortController();
			const cancelled = callHost("cancel", {}, ctrl.signal).catch((error: Error) => error.name);
			ctrl.abort();
			mock.timers.enable({ apis: ["setTimeout"] });
			const timeout = callHost("timeout", {}).catch((error: Error) => error.message);
			mock.timers.tick(16 * 60_000);
			mock.timers.reset();
			// stdout and IPC are independent pipes. Ensure the parent handled
			// both cancellations before we publish the JSONL result.
			await callHost("barrier", null);
			assistant(JSON.stringify({ batched, rejected, cancelled: await cancelled, timeout: await timeout, baseline, after: listeners() }));
			break;
		}
		case "pending":
			await callHost("pending", {}).catch((error: Error) => writeFileSync("disconnect.txt", error.message));
			return;
		case "aborted": return settle(true);
		case "error": assistant("", "error"); break;
		case "long":
			for (let i = 0; i < 50; i++) emit({ type: "tool_execution_start", toolName: "read" });
			assistant("x".repeat(60_000) + "end");
			break;
		default: assistant(task);
	}
	settle();
}

let buffer = "";
for await (const chunk of process.stdin.setEncoding("utf8")) {
	const lines = (buffer + chunk).split("\n");
	buffer = lines.pop()!;
	for (const line of lines) await command(JSON.parse(line));
}
