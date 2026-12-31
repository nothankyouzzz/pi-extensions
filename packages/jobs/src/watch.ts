import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { service } from "@nothankyouzzz/pi-kit/extension";
import { hasUnsafeCharacters, type JobManager, type Trigger, type WatchEvent } from "./manager.ts";

const usage = "Usage: /jobs watch [--wake] <id> [exit|failure|match <literal>] · /jobs unwatch <id>";

function delivery(pi: ExtensionAPI, ctx: ExtensionCommandContext, id: string, wake: boolean, valid: () => boolean) {
	return (event: WatchEvent) => {
		if (!valid()) return false;
		const detail = event === "matched" ? "output matched" : event === "timed_out" ? "timed out" : event;
		const text = `Job ${id}: ${detail}. See /jobs ${id}.`;
		// Never queue a delayed wake, attach logs or forward the match phrase.
		const idle = wake && ctx.isProjectTrusted() && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText();
		let woke = false;
		if (idle) {
			try {
				pi.sendMessage({ customType: "job-watch", display: true,
					content: text + " Notification only. Briefly inform the user; no further actions are authorized." },
				{ triggerTurn: true });
				woke = true;
			} catch { /* No retry: keep the notice local. */ }
		}
		if (!woke) ctx.ui.notify(text + (wake ? " No model wake." : ""), event === "failed" || event === "timed_out" ? "warning" : "info");

		// A match can fire before exit. Notify at the delivery boundary, not
		// on every job state transition. A banner cannot undo local delivery.
		try { service(pi, "pi.jobs.watch.v1")?.(event); } catch { /* optional Activity integration */ }
		return true;
	};
}

export async function watchCommand(pi: ExtensionAPI, manager: JobManager, ctx: ExtensionCommandContext, args: string) {
	const warn = (message: string) => ctx.ui.notify(message, "warning");
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		if (ctx.hasUI) warn("Job watches require the interactive Pi TUI.");
		return;
	}
	if (args === "watch") {
		const lines = manager.watches().map(item => item.id + " · " + item.on);
		return ctx.ui.notify(lines.length ? lines.join("\n") : "No active job watches. " + usage, "info");
	}
	const cancel = /^unwatch\s+(j\d+)$/.exec(args);
	if (cancel) return ctx.ui.notify(manager.unwatch(cancel[1]) ? "Watch cancelled." : "No watch for that job.", "info");
	const parts = /^watch\s+(?:(--wake)\s+)?(j\d+)(?:\s+(exit|failure|match))?(?:\s+(.+))?$/.exec(args);
	if (!parts) return warn(usage);
	const [, flag, id, mode = "exit", match] = parts;
	if ((mode === "match") !== !!match || (match && (match.length > 200 || hasUnsafeCharacters(match)))) return warn(usage);
	const trigger: Trigger = mode === "match" ? { match } : mode === "failure" ? "failure" : "exit";
	const generation = manager.generation;
	const valid = () => generation === manager.generation && !ctx.signal?.aborted;
	if (manager.get(id)?.status !== "running") return warn("Choose a running job.");
	if (flag) {
		if (!ctx.isProjectTrusted()) return warn("Trust this project before requesting a model wake.");
		const approved = await ctx.ui.confirm("Allow one model wake?",
			`Job ${id} · ${mode}. If Pi is idle, this can start one billable model turn. The notice adds no logs or commands. The normal conversation context still goes to your provider. Otherwise the notice stays local.`,
			{ signal: ctx.signal });
		if (!valid() || !approved) return;
	}
	try {
		manager.watch(id, trigger, delivery(pi, ctx, id, !!flag, valid));
	} catch (error) {
		return warn(error instanceof Error ? error.message : "Could not arm watch.");
	}
	if (manager.watches().some(item => item.id === id)) ctx.ui.notify(`Watching ${id} · ${mode} · ${flag ? "one wake if idle" : "local only"}`, "info");
}
