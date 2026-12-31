import { generateDiffString, truncateHead, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { scriptGroup, service, sessionGuard, toolResult } from "@nothankyouzzz/pi-kit/extension";
import { commit, prepare, snapshots } from "@nothankyouzzz/pi-workspace/extension";
import { Type } from "typebox";
import { registerHelpers } from "./helpers.ts";

const namespace = { name: "workspace", description: "Versioned multi-file reads and exact replacements in trusted projects." };
const path = Type.String({ minLength: 1, maxLength: 4096 });
const version = Type.String({ pattern: "^[a-f0-9]{64}$" });
const count = { minItems: 1, maxItems: 20 };
const strict = { additionalProperties: false };
const replacement = Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, strict);
const file = Type.Object({ path, version, edits: Type.Array(replacement, { minItems: 1, maxItems: 100 }) }, strict);

export default function workspaceTools(pi: ExtensionAPI) {
	if (isWorker()) return;
	registerHelpers(pi);
	const capture = sessionGuard(pi);
	const surface = scriptGroup(pi, ["workspace__read", "workspace__edit"], "Use workspace for versioned batch reads/edits.");
	function scope(ctx: ExtensionToolContext, signal?: AbortSignal, write = false) {
		const owner = capture(ctx);
		if (!owner) throw new Error("Workspace unavailable.");
		function trusted() {
			if (!owner?.current() || !ctx.isProjectTrusted()) throw new Error("A current trusted workspace is required.");
			const tools = new Set(ctx.tools.map(t => t.name));
			if (!tools.has("read") || (write && !tools.has("edit"))) throw new Error("Underlying file tools are disabled.");
		}
		return { cwd: owner.cwd, trusted, check() { signal?.throwIfAborted(); owner.ioSignal.throwIfAborted(); trusted(); } };
	}
	pi.registerTool({
		...surface, namespace, name: "workspace__read", label: "Read workspace files",
		description: "Read 1–20 existing UTF-8 files with versions (256 KiB each, 1 MiB total). Rejects symlinks, sensitive paths and duplicate targets.",
		annotations: { readOnlyHint: true },
		parameters: Type.Object({ paths: Type.Array(path, count) }, strict),
		outputSchema: Type.Object({ files: Type.Array(Type.Object({ path, version, content: Type.String() })) }),
		async execute(_, { paths }, signal, _update, ctx) {
			const { cwd, check } = scope(ctx, signal);
			const files = (await snapshots(cwd, paths, check)).map(s => ({ path: s.path.rel, version: s.version, content: s.file.text }));
			const text = truncateHead(files.map(f => `${f.path} · ${f.version}\n${f.content}`).join("\n\n"));
			return toolResult(text.content + (text.truncated ? "\n[Display truncated; request fewer files or use read.]" : ""), { files }, undefined);
		},
	});
	pi.registerTool({
		...surface, namespace, name: "workspace__edit", label: "Edit workspace files", executionMode: "sequential",
		description: "Use versions from workspace__read. Validate all exact, unique, non-overlapping replacements before writing. dryRun previews only. Atomic per file, with guarded rollback on failure.",
		parameters: Type.Object({ files: Type.Array(file, count), dryRun: Type.Optional(Type.Boolean()) }, strict),
		outputSchema: Type.Object({ applied: Type.Boolean(), files: Type.Array(Type.Object({ path, version,
			changed: Type.Boolean(), diff: Type.String(), truncated: Type.Boolean() })) }),
		async execute(_, input, signal, _update, ctx) {
			const { cwd, check, trusted } = scope(ctx, signal, true);
			const plan = await prepare(cwd, input.files, check);
			const files = plan.map(item => {
				const changed = item.file.text !== item.text;
				const preview = truncateHead(changed ? generateDiffString(item.file.text, item.text, 2).diff : "",
					{ maxBytes: Math.floor(40000 / plan.length), maxLines: 300 });
				return { path: item.path.rel, version: item.version, changed, diff: preview.content, truncated: preview.truncated };
			});
			if (!input.dryRun) {
				const changes = await commit(plan, check, trusted);
				for (const change of changes) files.find(f => f.path === change.path)!.version = change.version;
				// Observers cannot turn a committed edit into a reported failure.
				try { service(pi, "pi.changes.record.v1")?.(changes); } catch { /* optional capture */ }
			}
			const text = [input.dryRun ? "Preview only" : "Applied", ...files.map(f =>
				`${f.path} · ${f.version}\n${f.changed ? f.diff : "unchanged"}${f.truncated ? "\n[Diff truncated]" : ""}`)].join("\n");
			return toolResult(text, { applied: !input.dryRun, files }, undefined);
		},
	});
}
