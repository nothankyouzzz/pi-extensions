import { copyToClipboard, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { offerSideEditor } from "@nothankyouzzz/pi-contracts/side";
import { onBranchChange, plainLine } from "@nothankyouzzz/pi-kit/extension";
import { btwKeys, chat, type SavedChat } from "./chat.ts";
import { createThread, type Thread } from "./thread.ts";

function output(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error") {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(text + "\n");
	else process.stderr.write(text + "\n");
}

export default function btw(pi: ExtensionAPI) {
	const bindings = btwKeys.register(pi);
	let active: AbortController | undefined;
	let saved: { thread: Thread; view: SavedChat } | undefined;
	let withdraw: (() => void) | undefined;

	function reset() {
		saved = undefined;
		active?.abort();
	}

	pi.on("session_start", () => {
		reset();
		withdraw?.();
		withdraw = offerSideEditor(pi, async (ctx, draft) => {
			if (active || ctx.mode !== "tui" || !ctx.hasUI) return false;
			await open(ctx, "", draft);
			return true;
		});
	});
	onBranchChange(pi, reset);
	pi.on("session_shutdown", () => { withdraw?.(); reset(); });

	async function open(ctx: ExtensionCommandContext, args: string, draft?: string) {
		if (active) return output(ctx, "A BTW chat is already open.", "warning");
		if (args === "--clear") {
			const message = saved ? "Hidden BTW chat discarded." : "No hidden BTW chat.";
			saved = undefined;
			return output(ctx, message, "info");
		}
		const lifetime = new AbortController();
		active = lifetime;
		const signal = ctx.signal ? AbortSignal.any([lifetime.signal, ctx.signal]) : lifetime.signal;
		try {
			const fresh = /^--fresh(?:\s|$)/.test(args);
			let question = args.replace(/^--(?:fresh)?(?:\s+|$)/, "");
			if (ctx.mode !== "tui" && !question) {
				if (!ctx.hasUI) return output(ctx, "Usage: /btw [--fresh] <question>", "warning");
				question = (await ctx.ui.input("BTW · Temporary chat", "Ask a question…", { signal }))?.trim() ?? "";
				if (!question) return;
			}
			if (signal.aborted) return;
			const resume = !args && draft === undefined && ctx.mode === "tui" ? saved : undefined;
			if (resume) saved = undefined;
			const thread = resume?.thread ?? createThread(ctx, fresh);
			if (ctx.mode !== "tui") {
				const reply = await thread.ask(question, signal, () => {});
				if (!signal.aborted) output(ctx, reply.text, "info");
				return;
			}
			const insert = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) =>
				chat(thread, question, {
					tui, theme, bindings: bindings(), copy: copyToClipboard, done, signal, draft, resume: resume?.view,
					hide: saved ? undefined : view => { saved = { thread, view }; },
				}), { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } });
			if (insert && !signal.aborted) {
				const current = ctx.ui.getEditorText();
				ctx.ui.setEditorText(current ? current + "\n\n" + insert : insert);
			} else if (saved?.thread === thread && !signal.aborted) {
				ctx.ui.notify("BTW hidden · /btw to resume · /btw --clear to discard", "info");
			}
		} catch (error) {
			if (!signal.aborted) output(ctx, "/btw: " + plainLine(error instanceof Error ? error.message : "Request failed."), "error");
		} finally {
			active = undefined;
		}
	}

	pi.registerCommand("btw", {
		description: "Open or resume a temporary chat · /btw [--fresh] [question] · --clear discards a hidden chat",
		getArgumentCompletions(prefix) {
			if (!prefix.startsWith("-")) return null;
			const options = [
				{ value: "--fresh", label: "--fresh", description: "Start without the parent chat" },
				{ value: "--clear", label: "--clear", description: "Forget the hidden chat" },
			].filter(o => o.value !== prefix && o.value.startsWith(prefix));
			return options.length ? options : null;
		},
		handler: (args, ctx) => open(ctx, args.trim()),
	});
}
