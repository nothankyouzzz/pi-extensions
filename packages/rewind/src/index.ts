import { generateDiffString, truncateHead, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerActivityPanel } from "@nothankyouzzz/pi-contracts/activity";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { branchScope, offer, showError, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { CheckpointBook, type TrackedChange } from "./checkpoints.ts";
import { readTrackedFile, resolveTrackedPath, RewindFileError } from "./files.ts";
import { listText } from "./format.ts";
import { createRewindPanel, type RewindAction } from "./panel.ts";

const actions = ["on", "off", "list"];

function announce(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

function formatError(error: unknown): string {
	const message = error instanceof Error ? error.message : "Unexpected error.";
	return plainLine(message);
}

export default function rewind(pi: ExtensionAPI) {
	if (isWorker()) return;
	const book = new CheckpointBook();
	let restoring = false;
	let endTurn: (() => void) | undefined;

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus("rewind", book.enabled ? `Rewind: on · ${book.size}` : undefined);
	}

	function unchanged(snapshot: TrackedChange) {
		const current = book.get(snapshot.id);
		return current && current.identity === snapshot.identity && current.lastSeq === snapshot.lastSeq
			&& current.path === snapshot.path && current.turn === snapshot.turn && current.root === snapshot.root
			&& current.after === snapshot.after && current.before === snapshot.before ? current : undefined;
	}

	async function restoreChange(snapshot: TrackedChange, ctx: ExtensionCommandContext): Promise<void> {
		if (restoring) {
			announce(ctx, "A restore is already in progress.", "warning");
			return;
		}
		if (!ctx.isIdle()) {
			announce(ctx, "Wait until Pi is idle before restoring a file.", "warning");
			return;
		}
		if (!ctx.isProjectTrusted()) {
			announce(ctx, "Trust this project with /trust before restoring a file.", "warning");
			return;
		}
		const current = unchanged(snapshot);
		if (!current) return announce(ctx, "Checkpoint changed; reopen /rewind.", "warning");
		if (current.before === undefined) {
			announce(ctx, "Created files are review only; rewind never deletes them.", "warning");
			return;
		}
		const generation = book.generation;
		const signal = ctx.signal;
		if (signal?.aborted) return;
		let confirmed = false;
		try {
			confirmed = await ctx.ui.confirm(
				`Restore ${plainLine(current.path)}?`,
				"Overwrite this file with the recorded pre-edit text? The current contents must still equal the recorded post-edit text, and a backup copy is saved to a temporary file first.",
				signal ? { signal } : undefined,
			);
		} catch (error) {
			if (!signal?.aborted) announce(ctx, `Restore refused: ${formatError(error)}`, "error");
			return;
		}
		if (signal?.aborted) return;
		if (!confirmed) {
			announce(ctx, `Restore cancelled. ${plainLine(current.path)} was not changed.`, "info");
			return;
		}
		if (!unchanged(snapshot)) {
			announce(ctx, "Checkpoint changed; refusing to restore.", "error");
			return;
		}
		const guard = () => {
			signal?.throwIfAborted();
			if (book.generation !== generation) throw new RewindFileError("stale", "Session or workspace changed; refusing to restore.");
			if (!ctx.isProjectTrusted()) throw new RewindFileError("stale", "Project is no longer trusted; refusing to restore.");
			if (!ctx.isIdle()) throw new RewindFileError("busy", "Pi is busy; refusing to restore.");
		};
		restoring = true;
		try {
			const result = await book.restore(current.id, ctx.cwd, guard);
			updateStatus(ctx);
			announce(ctx, `Restored ${plainLine(current.path)} from checkpoint #${current.id}. Backup of the previous contents: ${result.backup}`, "info");
		} catch (error) {
			announce(ctx, `Restore refused: ${formatError(error)}`, "error");
		} finally {
			restoring = false;
		}
	}

	async function exportChange(snapshot: TrackedChange, ctx: ExtensionCommandContext): Promise<void> {
		const current = unchanged(snapshot);
		if (!current) return announce(ctx, "Checkpoint changed; reopen /rewind.", "warning");
		try {
			const path = await book.exportChange(current.id);
			announce(ctx, `Exported recorded pre-edit contents of ${plainLine(current.path)} to ${path}. Original file untouched.`, "info");
		} catch (error) {
			if (error instanceof RewindFileError) return announce(ctx, `Export refused: ${formatError(error)}`, "error");
			await showError(ctx, { title: "Rewind", summary: "Could not export a backup.",
				recovery: "Check the temporary directory and available disk space. The original file is untouched.", error });
		}
	}

	async function openPreview(ctx: ExtensionCommandContext, review?: string): Promise<void> {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			announce(ctx, "Interactive preview requires the Pi TUI. Use /rewind list for text output.", "warning");
			return;
		}
		const changes = book.list();
		const snapshot = review === "last" ? changes.filter(item => item.turn === changes[0].turn)
			: review === "request" ? book.review("request") : changes;
		const byId = new Map(snapshot.map(change => [change.id, change]));
		let action: RewindAction | undefined;
		try {
			action = await ctx.ui.custom<RewindAction | undefined>((tui, theme, keys, done) =>
				createRewindPanel({
					changes: snapshot,
					review: review === "last" ? "Last captured turn" : review === "request" ? "Last captured request" : review ? "Session edits" : undefined,
					enabled: book.enabled,
					theme,
					keys,
					height: () => Math.max(1, tui.terminal.rows - 2),
					redraw: () => tui.requestRender(),
					done,
				}), { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
		} catch (error) {
			if (!ctx.signal?.aborted) await showError(ctx, { title: "Rewind", summary: "Could not open the preview.",
				recovery: "Run /rewind list to inspect captured edits before retrying.", error });
			return;
		}
		if (review || !action) return;
		const change = byId.get(action.id);
		if (!change) return;
		if (action.type === "export") await exportChange(change, ctx);
		else await restoreChange(change, ctx);
	}

	function stopCapture(ctx: ExtensionContext, reset = false) {
		endTurn?.();
		endTurn = undefined;
		if (reset) { book.reset(); restoring = false; }
		else book.disable();
		updateStatus(ctx);
	}
	branchScope(pi, ctx => stopCapture(ctx, true));

	pi.on("before_agent_start", event => { if (event.messageType === "user") book.beginRequest(); });
	offer(pi, "pi.changes.record.v1", files => book.recordBatch(files));
	offer(pi, "pi.changes.review.v1", async (cwd, scope, path) => {
		const generation = book.generation;
		if (!book.enabled) throw new Error("Enable /rewind on before editing to review captured changes.");
		const records = book.review(scope).filter(c => path === undefined || c.path === path);
		if (path && !records.length) throw new Error("No captured edits for that path.");
		const output = [];
		for (const record of records) {
			const target = await resolveTrackedPath(cwd, record.path);
			if (target.root !== record.root || book.generation !== generation) throw new Error("Edit scope changed.");
			const file = await readTrackedFile(target).catch(() => undefined);
			const current = !!file?.exists && file.identity === record.identity && file.text === record.after;
			const patch = path ? truncateHead(generateDiffString(record.before ?? "", record.after, 3).diff,
				{ maxBytes: Math.floor(24000 / records.length), maxLines: 600 }) : undefined;
			output.push({ path: record.path, tool: record.tool, turn: record.turn, request: record.request ?? 0,
				created: record.before === undefined, current,
				...(patch && { patch: patch.content.split("\n").map(line => plainLine(line)).join("\n"), truncated: patch.truncated }) });
		}
		if (book.generation !== generation || !book.enabled) throw new Error("Edit scope changed.");
		return output;
	});

	pi.on("turn_start", (event, ctx) => {
		if (!book.enabled) return;
		if (!ctx.isProjectTrusted()) return stopCapture(ctx);
		book.beginTurn(event.turnIndex);
	});

	pi.on("agent_settled", () => {
		book.settle();
	});

	pi.on("tool_call", async (event, ctx) => {
		if (restoring || !book.enabled) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!ctx.isProjectTrusted()) return stopCapture(ctx);
		await book.toolCall(event.toolCallId, event.toolName, event.input, ctx);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (restoring || !book.enabled) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!ctx.isProjectTrusted()) return stopCapture(ctx);
		const change = await book.toolResult(event.toolCallId, event.isError, ctx);
		if (change) updateStatus(ctx);
	});

	offerActivityPanel(pi, "edits", openPreview);
	pi.registerCommand("rewind", {
		description: "Review and selectively restore opted-in edit/write checkpoints (/rewind [on|off|list])",
		getArgumentCompletions(prefix) {
			const value = prefix.trim().toLowerCase();
			if (actions.includes(value)) return null;
			const matches = actions.filter(action => action.startsWith(value)).map(value => ({ value, label: value }));
			return matches.length ? matches : null;
		},
		async handler(args, ctx) {
			const action = args.trim().toLowerCase();
			if (action === "on") {
				if (!ctx.isProjectTrusted()) {
					announce(ctx, "Trust this project with /trust before enabling /rewind.", "warning");
					return;
				}
				if (!ctx.isIdle()) {
					announce(ctx, "Wait until Pi is idle before enabling /rewind.", "warning");
					return;
				}
				try {
					await book.enable(ctx.cwd);
					if (!book.enabled) return;
					endTurn ??= pi.on("turn_end", event => book.endTurn(event.turnIndex));
					updateStatus(ctx);
					announce(ctx, "Rewind on · recording edit and write checkpoints in memory for this session. Captured patches are available to change_summary.", "info");
				} catch (error) {
					announce(ctx, `Rewind could not start: ${formatError(error)}`, "error");
				}
				return;
			}
			if (action === "off") {
				stopCapture(ctx);
				announce(ctx, book.size
					? `Rewind off · capture stopped · ${book.size} existing change${book.size === 1 ? "" : "s"} remain available for review until this session ends.`
					: "Rewind off · capture stopped.", "info");
				return;
			}
			if (action === "list") {
				announce(ctx, listText(book.list(), book.enabled), "info");
				return;
			}
			if (action) {
				announce(ctx, "Usage: /rewind [on|off|list]", "warning");
				return;
			}
			await openPreview(ctx);
		},
	});
}
