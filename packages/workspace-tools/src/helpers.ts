import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// This is source for Pi's QuickJS worker, not a second tool dispatcher.
// Keep it static: no host bindings, serialized functions or session data.
const helpers = String.raw`(() => {
	function checked(value) {
		let error;
		if (value?.isError === true && Array.isArray(value.content)) error = "Tool returned isError";
		else if (typeof value?.exit_code === "number" && typeof value.truncated === "boolean" &&
			(typeof value.output === "string" || (value.truncated && value.full_output_path))) {
			if (value.exit_code !== 0) error = "bash exit " + value.exit_code;
			else if (value.truncated) error = "bash output truncated";
		}
		if (error) {
			const detail = value.full_output_path || value.full_output_error || (typeof value.output === "string" && value.output.slice(-500));
			throw Object.assign(new Error(detail ? error + ": " + detail : error), { result: value });
		}
		return value;
	}

	async function shell(command, timeout) {
		const result = checked(await tools.bash({ command, timeout }));
		if (result?.exit_code !== 0 || typeof result.output !== "string") throw new Error("Expected structured bash output");
		return result.output;
	}

	async function batch(items, run) {
		const rows = [];
		let next = 0;
		async function worker() {
			while (next < items.length) {
				const i = next++;
				try {
					rows[i] = { ok: true, value: await run(items[i]) };
				} catch (e) {
					rows[i] = { ok: false, error: String(e?.message ?? e), value: e?.result };
				}
			}
		}
		await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
		return rows;
	}

	async function parallel(tasks) {
		if (!tasks || typeof tasks !== "object" || Array.isArray(tasks)) throw new TypeError("Expected { name: () => ... }");
		const entries = Object.entries(tasks);
		for (const [name, run] of entries) {
			if (typeof run !== "function") throw new TypeError(name + " must be a function");
		}
		const rows = await batch(entries, async ([, run]) => checked(await run()));
		return Object.fromEntries(entries.map(([name], i) => [name, rows[i]]));
	}

	async function readMany(paths) {
		if (!Array.isArray(paths)) throw new TypeError("Expected an array of paths or read inputs");
		const inputs = paths.map(p => typeof p === "string" ? { path: p } : p);
		const rows = await batch(inputs, async input => {
			const content = await tools.read(input);
			if (typeof content !== "string") throw new Error("Expected text; use image(await tools.read(...)) for images");
			return content;
		});
		return rows.map((row, i) => ({
			path: inputs[i]?.path, ok: row.ok, ...(row.ok ? { content: row.value } : { error: row.error })
		}));
	}

	return [{ readMany }, parallel, shell];
})()`;

const directive = /^([ \t]*\/\/ @options:[^\n]*\n)?[ \t]*\/\/ @helpers[ \t]*(?=\r?\n|$)/;

export function registerHelpers(pi: ExtensionAPI) {
	pi.on("before_agent_start", ({ systemPromptOptions: { sections, selectedTools } }) => {
		if (!selectedTools.includes("codemode")) return;
		const methods = [
			selectedTools.includes("read") && "fs.readMany(paths) → [{path,ok,content?,error?}]",
			selectedTools.includes("bash") && "shell(cmd,timeout?) → text or throws",
			"parallel({name:()=>…}) → {name:{ok,value?,error?}}",
		].filter(Boolean);
		const hint = "Optional // @helpers line first (or after @options) enables async " + methods.join(", ") + ".";
		sections.script_tools = [sections.script_tools, hint].filter(Boolean).join("\n");
	});

	pi.on("tool_call", ({ toolName, input }) => {
		if (toolName !== "codemode" || typeof input.code !== "string") return;
		const match = directive.exec(input.code);
		if (!match) return;
		// Only the validated execution copy changes. Leave @options first, the
		// script's line numbers intact and its own directive prologue in scope.
		const body = input.code.slice(match[0].length);
		input.code = `${match[1] ?? ""}return (async (fs, parallel, shell) => {${body}\n})(...${helpers});`;
	});
}
