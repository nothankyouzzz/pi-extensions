import { constants, lstatSync } from "node:fs";
import { mkdir, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { CURRENT_SESSION_VERSION, SessionManager, type ExtensionContext, type FileEntry } from "@earendil-works/pi-coding-agent";
import { plainLine, publishPrivateCopy, readJsonlRange } from "@nothankyouzzz/pi-kit/extension";
import { workerModel } from "./launch.ts";
import type { WorkerOptions } from "./types.ts";

const storageName = "worker-sessions";

interface SessionRequest {
	kind: WorkerOptions["kind"];
	session: string;
	label: string;
	tools: readonly string[];
	model?: string;
	thinking?: string;
	speed?: WorkerOptions["speed"];
	sharedTasks?: readonly string[];
}

// Look at Pi filenames, not the contents of every conversation in every project.
// A nonstandard filename can always be supplied by path.
async function directory(path: string) {
	return readdir(path, { withFileTypes: true }).catch(error => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
}

async function locate(ctx: ExtensionContext, agentDir: string, ref: string, signal: AbortSignal) {
	if (ref.endsWith(".jsonl")) return { file: resolve(ctx.cwd, ref.startsWith("~/") ? join(homedir(), ref.slice(2)) : ref), id: undefined };
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(ref)) throw new Error("Specify a Pi session ID, prefix or .jsonl path.");
	const root = join(agentDir, "sessions");
	const dirs = new Set([ctx.sessionManager.getSessionDir(), join(agentDir, storageName)]);
	for (const item of await directory(root)) if (item.isDirectory()) dirs.add(join(root, item.name));
	const matches: { file: string; id: string }[] = [];
	for (const dir of dirs) {
		if (!dir) continue;
		signal.throwIfAborted();
		for (const item of await directory(dir)) {
			if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
			const divider = item.name.indexOf("_");
			const id = item.name.slice(divider + 1, -6);
			if (divider > 0 && id.startsWith(ref)) matches.push({ file: join(dir, item.name), id });
		}
	}
	const exact = matches.filter(m => m.id === ref);
	const candidates = exact.length ? exact : matches;
	if (!candidates.length) throw new Error("No matching saved session. Try its .jsonl path.");
	if (candidates.length > 1) throw new Error("Ambiguous session ID. Use a longer prefix or the .jsonl path.");
	return candidates[0];
}

interface Selection { provider: string; modelId: string; order: number }
interface Branch { change?: Selection; reply?: Selection & { thinking?: string }; thinking?: string }

async function inspect(file: FileHandle, size: number, signal: AbortSignal, registry: ExtensionContext["modelRegistry"]) {
	// Parent-before-child ordering rejects cycles. Retain only the settings at
	// each possible branch point; no messages, tool results or image payloads.
	const states = new Map<string, Branch>();
	const tree: { header?: { id: string; cwd: string; offset: number }; leaf: Branch } = { leaf: {} };
	await readJsonlRange(file, (line, offset) => {
		let entry: FileEntry;
		try { entry = JSON.parse(line); } catch { throw new Error("Invalid or incomplete session JSONL."); }
		if (!tree.header) {
			if (entry?.type !== "session" || entry.version !== CURRENT_SESSION_VERSION || typeof entry.id !== "string" ||
				!entry.id || typeof entry.cwd !== "string" || !isAbsolute(entry.cwd)) throw new Error("Invalid or unsupported Pi session header.");
			tree.header = { id: entry.id, cwd: entry.cwd, offset };
			return;
		}
		if (!entry || typeof entry.type !== "string" || entry.type === "session" || typeof entry.id !== "string" ||
			!entry.id || entry.id.length > 256 || states.has(entry.id) || (entry.type === "message" && !entry.message?.role)) {
			throw new Error("Invalid session tree.");
		}
		const parent = entry.parentId === null ? {} : states.get(entry.parentId);
		if (!parent) throw new Error("Invalid session tree.");
		let leaf: Branch;
		const order = states.size;
		if (order >= 500_000) throw new Error("Session exceeds 500,000 entries.");
		if (entry.type === "model_change") {
			leaf = { ...parent, change: { provider: entry.provider, modelId: entry.modelId, order } };
		} else if (entry.type === "thinking_level_change") {
			leaf = { ...parent, thinking: entry.thinkingLevel };
		} else if (entry.type === "message" && entry.message.role === "assistant" && entry.message.api !== "pi-virtual") {
			const { provider, model, thinkingLevel } = entry.message;
			leaf = { ...parent, reply: { provider, modelId: model, order, thinking: thinkingLevel } };
		} else leaf = parent;
		states.set(entry.id, leaf);
		tree.leaf = leaf;
	}, { maxBytes: size, maxLineBytes: 32 * 1024 * 1024, signal, strict: true });
	const { header, leaf } = tree;
	const { change, reply } = leaf;
	if (!header || !reply) throw new Error("The saved branch needs an assistant response.");
	const thinking = leaf.thinking ?? reply.thinking;
	// Match Pi's resume selection: the latest response wins unless a later
	// model change or an active virtual router owns the selection.
	const { provider, modelId } = change && (change.order > reply.order ||
		registry.find(change.provider, change.modelId)?.api === "pi-virtual") ? change : reply;
	return { header, provider, modelId, thinking };
}

export type SessionForker = ReturnType<typeof sessionForker>;

/** Bind to a single coordinator. WorkerLease discards only unaccepted copies. */
export function sessionForker(ctx: ExtensionContext, agentDir: string, active: () => ReadonlySet<string>) {
	return (args: SessionRequest, signal: AbortSignal) => prepareSessionFork(ctx, agentDir, active, args, signal);
}

async function prepareSessionFork(ctx: ExtensionContext, agentDir: string, active: () => ReadonlySet<string>, args: SessionRequest, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!ctx.isProjectTrusted()) throw new Error("Trust the coordinator project before starting workers.");
	if (!ctx.hasUI) throw new Error("Forking a saved session requires confirmation in Pi TUI or RPC mode.");
	if (!args.session) throw new Error("Missing saved session.");
	const source = await locate(ctx, agentDir, args.session, signal);
	signal.throwIfAborted();
	const file = await open(source.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try { return await capture(file, source, ctx, agentDir, active, args, signal); }
	finally { await file.close(); }
}

async function capture(file: FileHandle, source: { file: string; id?: string }, ctx: ExtensionContext, agentDir: string,
	active: () => ReadonlySet<string>, args: SessionRequest, signal: AbortSignal) {
	const before = await file.stat({ bigint: true });
	if (!before.isFile() || before.size > 512n * 1024n * 1024n) throw new Error("Expected a regular session file up to 512 MiB.");
	const size = Number(before.size);
	const { header, provider, modelId, thinking: recorded } = await inspect(file, size, signal, ctx.modelRegistry);
	signal.throwIfAborted();
	if (source.id && source.id !== header.id) throw new Error("Session ID does not match the file header.");
	if (header.id === ctx.sessionManager.getSessionId()) throw new Error("Use fork: true to copy the caller's own session.");
	const cwd = await realpath(header.cwd);
	const project = await stat(cwd, { bigint: true });
	if (!project.isDirectory()) throw new Error("Session working directory is not a directory.");
	const original = `${provider}/${modelId}`;
	// Resolve an explicit model exactly as for other workers, but treat effort
	// independently: neither worker preferences nor "inherit" override it.
	const model = args.model === undefined ? original : workerModel(ctx, agentDir, args.model).model;
	const thinking = args.thinking ?? recorded;
	if (!thinking) throw new Error("The saved branch has no recorded thinking level. Specify thinking for this launch.");
	const matches = (m: { provider: string; id: string }) => `${m.provider}/${m.id}` === model;
	function check() {
		signal.throwIfAborted();
		const tools = active();
		if (!ctx.isProjectTrusted() || !tools.has(args.kind === "swarm" ? "swarm" : "invoke_subagent") ||
			args.tools.some(name => !tools.has(name)) || (args.sharedTasks && (!tools.has("task_list") || !tools.has("task_write")))) {
			throw new Error("Project trust or delegated tools changed. Retry.");
		}
		const current = lstatSync(source.file, { bigint: true });
		if (before.dev !== current.dev || before.ino !== current.ino || before.ctimeNs !== current.ctimeNs || before.size !== current.size) {
			throw new Error("Session changed during capture. Retry when idle.");
		}
		const target = lstatSync(cwd, { bigint: true });
		if (project.dev !== target.dev || project.ino !== target.ino) throw new Error("Session working directory changed.");
		const match = ctx.scopedModels.find(s => matches(s.model));
		const selected = ctx.scopedModels.length ? match?.model : ctx.modelRegistry.getAvailable().find(matches);
		if (!selected) throw new Error("The selected model is not available in the caller's model scope.");
		if ((match?.thinkingLevel && match.thinkingLevel !== thinking) || !getSupportedThinkingLevels(selected).some(level => level === thinking)) {
			throw new Error(`The requested thinking level conflicts with ${model} or the caller's model scope.`);
		}
	}
	check();
	const approved = await ctx.ui.confirm(`Fork saved session for ${args.kind === "swarm" ? "Swarm" : "Subagent"}?`, [
		`Source: ${plainLine(source.file)} (${plainLine(header.id)})`,
		`Run in: ${plainLine(cwd)}`,
		`Model: ${plainLine(original)} → ${plainLine(model)} · thinking: ${plainLine(recorded ?? "unrecorded")} → ${plainLine(thinking)}`,
		...(model !== original ? ["The new model receives session history. Encrypted reasoning or checkpoints may be incompatible."] : []),
		...(args.speed && args.speed !== "standard" ? [`Speed: ${args.speed} (may cost more)`] : []),
		`Worker: ${plainLine(args.label)} · tools: ${plainLine(args.tools.join(", ")) || "none"}`,
		...(args.sharedTasks ? [`Shared tasks: ${plainLine(args.sharedTasks.join(", "))}`] : []),
		...(args.kind === "swarm" ? ["Reports and posts are public to the team. Other members can wake this worker."] : []),
		"Copy the full history to disk and send the active context to this model. The worker uses its own instructions and can change files with delegated tools. Trust this project and history?",
	].join("\n"), { signal });
	if (!approved) throw new Error("Saved session delegation declined.");
	check();
	// Pi allocates the ID, path and header without writing a file. Open only
	// the private copy in the child, avoiding another --fork parse and rewrite.
	const sessionDir = join(agentDir, storageName);
	await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	const storage = lstatSync(sessionDir);
	if (!storage.isDirectory() || (process.platform !== "win32" && (storage.mode & 0o077))) {
		throw new Error(`Use a private worker session directory (mode 0700): ${sessionDir}`);
	}
	const manager = SessionManager.create(cwd, sessionDir, { parentSession: source.file });
	const copy = { path: manager.getSessionFile()!, id: manager.getSessionId() };
	const remove = await publishPrivateCopy(file, copy.path, manager.getHeader()!, header.offset, size, signal);
	try {
		check();
		return { cwd, model, thinking, sourceId: header.id, sessionDir, copy, check, remove };
	} catch (error) {
		await remove();
		throw error;
	}
}
