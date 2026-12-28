import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { publishActivity } from "@nothankyouzzz/pi-contracts/activity";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { ask } from "./dialog.ts";
import { fallback, outputSchema, parameters, plain, prepare, type Response, summary } from "./questions.ts";

export type { AskQuestionInput } from "./questions.ts";

function result(details: Response, text: string) {
	// Keep the full machine-readable answer even if someone pastes a large document.
	const lines = text.split("\n", 2000);
	if (lines.length === 2000 || Buffer.byteLength(text) > 50_000) {
		const buffer = Buffer.alloc(50_000);
		const end = buffer.write(lines.slice(0, 1999).join("\n"));
		text = buffer.toString("utf8", 0, end) + "\n[Text truncated]";
	}
	return { content: [{ type: "text" as const, text }], details, structuredContent: details };
}

function toolText(text: string, expanded = false) {
	const component = expanded ? new Text(text, 0, 0) : new TruncatedText(text, 0, 0);
	return {
		invalidate: () => component.invalidate(),
		// A wide grapheme cannot fit a one-column text component.
		render: (width: number) => width >= 2 ? component.render(width) : width === 1 ? ["…"] : [],
	};
}

export const tool: ToolDefinition<typeof parameters, Response> = {
	name: "ask_question",
	label: "Ask question",
	description: "Ask for decisions that need user input. Offer at least two alternatives per question and group related questions. Do not ask for secrets. Text output is limited to 50,000 bytes or 1,999 lines.",
	promptSnippet: "Collect user choices, including optional free-text replies",
	exposure: "model-only",
	executionMode: "sequential",
	parameters,
	outputSchema,
	async execute(_id, args, signal, _update, ctx) {
		const questions = prepare(args);
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			return result({ status: "unanswered", answers: [] }, fallback(questions));
		}
		const answers = await ask(ctx.ui, questions, signal ?? ctx.signal);
		if (!answers) return result({ status: "cancelled", answers: [] }, "Cancelled. No answers were submitted.");
		return result({ status: "answered", answers }, answers.map(a => `${a.id}: ${summary(a)}`).join("\n"));
	},
	renderCall(args, theme) {
		const items = Array.isArray(args?.questions) ? args.questions : [];
		const first = items[0]?.question;
		const title = items.length > 1 ? `${items.length} questions` : typeof first === "string" ? plain(first) : "";
		return toolText(theme.fg("toolTitle", theme.bold("ask_question ")) + theme.fg("muted", title));
	},
	renderResult({ details, content }, { expanded }, theme) {
		const text = content[0]?.type === "text" ? content[0].text : "";
		if (expanded) return toolText(text.split("\n").map(plain).join("\n"), true);
		const line = details?.status === "answered" ? text.replaceAll("\n", " · ") : text.split("\n", 1)[0];
		return toolText(theme.fg(details?.status === "answered" ? "success" : "muted", plain(line)));
	},
};

export default function askQuestion(pi: ExtensionAPI) {
	if (isWorker()) return;
	let generation = 0;
	const clear = () => { generation++; };
	pi.on("session_tree", clear);
	pi.on("session_shutdown", clear);
	pi.registerTool({
		...tool,
		async execute(id, args, signal, update, ctx) {
			if (!ctx.hasUI || ctx.mode !== "tui" || (signal ?? ctx.signal)?.aborted) {
				return tool.execute(id, args, signal, update, ctx);
			}
			const token = ++generation;
			const activity = { source: "ui", id: "question", label: "Question", detail: "answer requested" };
			publishActivity(pi, { ...activity, state: "waiting" });
			try { return await tool.execute(id, args, signal, update, ctx); }
			finally {
				if (token === generation) publishActivity(pi, { ...activity, state: "removed" });
			}
		},
	});
}
