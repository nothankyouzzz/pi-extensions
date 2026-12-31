import { truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const workerNamespace = { name: "workers", description: "Private delegation and public team tools. Only delegate on explicit request." };

// IPC results differ by action. Common fields aid discovery without changing
// object/array shapes or exposing a second, unbounded copy of a report.
export const workerOutput = Type.Union([
	Type.Object({
		started: Type.Optional(Type.Array(Type.Object({}))), workers: Type.Optional(Type.Array(Type.Object({}))),
		messages: Type.Optional(Type.Array(Type.Object({}))), truncated: Type.Optional(Type.Boolean()),
	}),
	Type.Array(Type.Unknown()),
]);

export function workerResult(data: unknown, maxBytes = 50 * 1024) {
	const { content, truncated } = truncateHead(JSON.stringify(data), { maxBytes, maxLines: 1900 });
	const text = truncated ? content + "\n[Response truncated; narrow the request.]" : content;
	const structuredContent = truncated ? { truncated: true, preview: content } : JSON.parse(content);
	return { content: [{ type: "text" as const, text }], details: undefined, structuredContent };
}
