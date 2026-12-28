import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { chat } from "./chat.ts";
import { createThread } from "./thread.ts";

function output(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error") {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

export default function btw(pi: ExtensionAPI) {
	let active: AbortController | undefined;
	pi.on("session_shutdown", () => { active?.abort(); });
	pi.registerCommand("btw", {
		description: "Ask a temporary side question · /btw [--fresh] [question]",
		getArgumentCompletions(prefix) {
			return prefix.startsWith("-") && prefix !== "--fresh" && "--fresh".startsWith(prefix)
				? [{ value: "--fresh", label: "--fresh", description: "Start without the parent chat" }] : null;
		},
		async handler(args, ctx) {
			if (active) return output(ctx, "A BTW chat is already open.", "warning");
			const lifetime = new AbortController();
			active = lifetime;
			const parent = ctx.signal;
			const signal = parent ? AbortSignal.any([lifetime.signal, parent]) : lifetime.signal;
			try {
				const fresh = /^--fresh(?:\s|$)/.test(args.trim());
				let question = args.trim().replace(/^--(?:fresh)?(?:\s+|$)/, "");
				if (ctx.mode !== "tui" && !question) {
					if (!ctx.hasUI) return output(ctx, "Usage: /btw [--fresh] <question>", "warning");
					question = (await ctx.ui.input("BTW · Temporary chat", "Ask a question…", { signal }))?.trim() ?? "";
					if (!question) return;
				}
				if (signal.aborted) return;
				const thread = createThread(ctx, fresh);
				if (ctx.mode !== "tui") {
					const reply = await thread.ask(question, signal, () => {});
					if (!signal.aborted) output(ctx, reply.text, "info");
					return;
				}
				const insert = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) =>
					chat(thread, question, { tui, theme, copy: copyToClipboard, done, signal }),
					{ overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
				if (insert && !signal.aborted) {
					// Never submit a message or replace a draft captured before the overlay.
					const draft = ctx.ui.getEditorText();
					ctx.ui.setEditorText(draft ? draft + "\n\n" + insert : insert);
				}
			} catch (error) {
				if (!signal.aborted) output(ctx, "/btw: " + plainLine(error instanceof Error ? error.message : "Request failed."), "error");
			} finally {
				active = undefined;
			}
		},
	});
}
