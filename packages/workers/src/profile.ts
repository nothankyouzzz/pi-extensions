import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const readers = ["read", "find", "ls", "grep"] as const;
export const writers = ["bash", "powershell", "write", "edit"] as const;

/** Both delegation modes honor the same user Markdown file policy. The caller
 * chooses a file in the user's agent directory, never in the current project. */
export async function readProfile(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 65536) throw new Error("Expected a regular agent file up to 64 KiB.");
		const { frontmatter: fields, body } = parseFrontmatter<Record<string, unknown>>(await file.readFile("utf8"));
		const { model, enable_write_tools: write } = fields;
		if (model !== undefined && (typeof model !== "string" || !model || /\s/.test(model))) throw new Error("Invalid model");
		if (write !== undefined && typeof write !== "boolean") throw new Error("Expected boolean enable_write_tools");
		const raw = typeof fields.tools === "string" ? fields.tools.split(",") : fields.tools;
		if (raw !== undefined && (!Array.isArray(raw) || raw.some(t => typeof t !== "string" || !t.trim()))) {
			throw new Error("Invalid tools in agent template.");
		}
		const names: string[] | undefined = raw?.map((t: string) => t.trim());
		const tools = write === false ? readers.filter(t => !names || names.includes(t)) : names;
		return {
			fields, instructions: body.trim(), tools, model: model === "inherit" ? undefined : model,
			write: write ?? (!tools || writers.some(t => tools.includes(t))),
		};
	} finally {
		await file.close();
	}
}
