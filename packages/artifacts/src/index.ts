import { truncateTail, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { branchScope, jsonResult, offer, scriptGroup } from "@nothankyouzzz/pi-kit/extension";
import { Type } from "typebox";
import { ArtifactStore } from "./store.ts";

const id = Type.String({ minLength: 1, maxLength: 64 });
const offset = Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based character offset." }));
const page = { id, source: Type.String(), job: Type.Optional(Type.String()), bytes: Type.Integer(), truncated: Type.Boolean(), nextOffset: offset };
const namespace = { name: "artifacts", description: "Read and search retained output by ID." };

function authorize(ctx: ExtensionToolContext, source?: string) {
	if (!source || !ctx.isProjectTrusted() || !ctx.tools.some(t => t.name === source)) {
		throw new Error("Artifact unavailable or its source tool is disabled.");
	}
}

export default function artifacts(pi: ExtensionAPI) {
	if (isWorker()) return;
	const store = new ArtifactStore();
	branchScope(pi, () => store.reset());
	offer(pi, "pi.artifacts.capture.v1", (source, job) => store.begin(source, job));
	offer(pi, "pi.artifacts.source.v1", id => store.source(id));
	// Keep Bash's own bounded machine projection. Never open a path taken
	// from tool output or infer that already truncated data was complete.
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "bash" || !ctx.isProjectTrusted() || ctx.signal?.aborted) return;
		const data = event.structuredContent;
		if (!data || typeof data !== "object" || !("output" in data) || typeof data.output !== "string") return;
		if (Buffer.byteLength(data.output) <= 12000 && !data.truncated) return;
		const sink = store.begin("bash");
		sink.append(data.output);
		const artifact = sink.finish(data.truncated === true);
		if (!artifact) return;
		const ref = "Artifact " + artifact.id + (artifact.truncated ? " (partial)" : "");
		const content = event.content.map(part => {
			if (part.type !== "text") return part;
			const tail = truncateTail(part.text, { maxBytes: 8000, maxLines: 160 });
			return tail.truncated ? { ...part, text: "[Showing output tail]\n" + tail.content } : part;
		});
		return { content: [...content, { type: "text", text: ref }], structuredContent: { ...data, artifact } };
	});
	const group = scriptGroup(pi, ["artifacts__read", "artifacts__search"], "Page or search retained artifacts.");
	pi.registerTool({
		...group, namespace, name: "artifacts__read", label: "Read artifact",
		description: "Page retained output by character offset. truncated means capture hit its byte cap, not that another page exists.",
		parameters: Type.Object({ id, offset, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12000 })) }, { additionalProperties: false }),
		outputSchema: Type.Object({ ...page, text: Type.String(), offset: Type.Integer(), chars: Type.Integer() }),
		async execute(_, input, signal, _update, ctx) {
			signal?.throwIfAborted();
			authorize(ctx, store.source(input.id));
			return jsonResult(store.read(input.id, input.offset, input.limit));
		},
	});
	pi.registerTool({
		...group, namespace, name: "artifacts__search", label: "Search artifact",
		description: "Find case-sensitive literal matches. Use hit offsets for artifacts__read.",
		parameters: Type.Object({ id, offset, query: Type.String({ minLength: 1, maxLength: 256 }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }, { additionalProperties: false }),
		outputSchema: Type.Object({ ...page, hits: Type.Array(Type.Object({ offset: Type.Integer(), snippet: Type.String() })) }),
		async execute(_, input, signal, _update, ctx) {
			signal?.throwIfAborted();
			authorize(ctx, store.source(input.id));
			return jsonResult(store.search(input.id, input.query, input.offset, input.limit));
		},
	});
	pi.registerCommand("artifacts", {
		description: "List retained artifacts for this branch",
		async handler(_, ctx) {
			if (!ctx.hasUI || !ctx.isProjectTrusted()) return;
			const lines = store.list().map(a => `${a.id} · ${a.job ?? a.source} · ${a.bytes} bytes${a.truncated ? " · partial" : ""}`);
			ctx.ui.notify(lines.join("\n") || "No retained artifacts.", "info");
		},
	});
}
