import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const option = Type.Object({
	label: Type.String({ minLength: 1, description: "Distinct choice. End with (recommended) to mark a suggestion." }),
	description: Type.Optional(Type.String({ description: "One reason to choose this option or a trade-off." })),
}, { additionalProperties: false });

const question = Type.Object({
	id: Type.Optional(Type.String({ description: "Stable key for the answer; defaults to q1, q2, etc." })),
	header: Type.Optional(Type.String({ description: "Short tab title." })),
	question: Type.String({ minLength: 1 }),
	options: Type.Array(option, { minItems: 2 }),
	multi_select: Type.Optional(Type.Boolean({ description: "Allow more than one choice (default false)." })),
	allow_custom: Type.Optional(Type.Boolean({ description: "Offer a free-text answer (default true)." })),
}, { additionalProperties: false });

export const parameters = Type.Object({ questions: Type.Array(question, { minItems: 1 }) }, { additionalProperties: false });
export type AskQuestionInput = Static<typeof parameters>;

const answer = Type.Object({
	id: Type.String(),
	question: Type.String(),
	selected: Type.Array(Type.String()),
	custom: Type.Union([Type.String(), Type.Null()]),
});
export const outputSchema = Type.Object({
	status: Type.Union([Type.Literal("answered"), Type.Literal("cancelled"), Type.Literal("unanswered")]),
	answers: Type.Array(answer),
});
export type Answer = Static<typeof answer>;
export type Response = Static<typeof outputSchema>;

// Model arguments and pasted text are data, never terminal markup.
export function plain(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text)).trim();
}

export function prepare(input: AskQuestionInput) {
	const [error] = Value.Errors(parameters, input);
	if (error) throw new Error(`ask_question ${error.instancePath || "input"}: ${error.message}`);

	// Reserve explicit IDs first, even when they appear after an anonymous question.
	const ids = input.questions.map(q => plain(q.id ?? ""));
	const reserved = new Set(ids);
	const used = new Set<string>();
	return input.questions.map((q, index) => {
		const base = `q${index + 1}`;
		let id = ids[index];
		if (!id || used.has(id)) {
			id = base;
			for (let suffix = 2; reserved.has(id) || used.has(id); suffix++) id = `${base}-${suffix}`;
		}
		used.add(id);
		const prompt = plain(q.question);
		if (!prompt) throw new Error(`${id}: question must not be blank`);
		const options = q.options.map(o => ({ label: plain(o.label), description: plain(o.description ?? "") }));
		const labels = new Set(options.map(o => o.label));
		if (labels.has("") || labels.size !== options.length) throw new Error(`${id}: use distinct, non-blank option labels`);
		return {
			id, prompt, options, header: plain(q.header ?? "") || id,
			multiple: q.multi_select ?? false, custom: q.allow_custom ?? true,
		};
	});
}

export type Question = ReturnType<typeof prepare>[number];

export function answered(a: Answer) {
	return a.selected.length > 0 || a.custom !== null;
}

export function summary(a: Answer) {
	return [...a.selected, ...(a.custom ? [`Other: ${a.custom}`] : [])].join(", ");
}

export function fallback(questions: Question[]) {
	const prompts = questions.map(q => {
		const mode = q.multiple ? "one or more" : "one";
		const choices = q.options.map(o => `- ${o.label}${o.description ? ` — ${o.description}` : ""}`);
		return [`${q.id}: ${q.prompt} (pick ${mode}${q.custom ? "; free text welcome" : ""})`, ...choices].join("\n");
	});
	return ["No interactive answers available. Ask the user in plain text:", ...prompts].join("\n\n");
}
