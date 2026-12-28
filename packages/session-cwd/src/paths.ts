import { access, constants, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

function unquote(input: string) {
	const text = input.trim();
	if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) {
		return text.slice(1, -1);
	}
	return sep === "/" ? text.replaceAll("\\ ", " ") : text;
}

function absolute(cwd: string, value: string) {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~" + sep)) return resolve(homedir(), value.slice(2));
	return resolve(cwd, value);
}

export async function destination(cwd: string, input: string, previous?: string) {
	const value = unquote(input);
	const target = value === "-" ? previous : absolute(cwd, value);
	if (!target) throw new Error("No previous working directory.");
	const resolved = await realpath(target);
	if (!(await stat(resolved)).isDirectory()) throw new Error(`Not a directory: ${resolved}`);
	await access(resolved, constants.R_OK | constants.X_OK);
	return resolved;
}

// Pi replaces the entire argument, not just its last path component.
export async function directories(cwd: string, prefix: string) {
	const value = unquote(prefix.replace(/^["'](?!.*["']$)/, ""));
	if (value === "~" || value === "..") return [{ value: value + "/", label: value + "/" }];
	const slash = Math.max(value.lastIndexOf("/"), value.lastIndexOf(sep));
	const base = value.slice(0, slash + 1);
	const partial = value.slice(slash + 1);
	const folder = absolute(cwd, base);
	try {
		const candidates = (await readdir(folder, { withFileTypes: true }))
			.filter(d => (d.isDirectory() || d.isSymbolicLink()) && d.name.startsWith(partial))
			.filter(d => !d.name.startsWith(".") || partial.startsWith("."))
			.sort((a, b) => a.name.localeCompare(b.name))
			.slice(0, 60);
		const items = await Promise.all(candidates.map(async d => {
			if (d.isSymbolicLink() && !await stat(join(folder, d.name)).then(s => s.isDirectory(), () => false)) return;
			const label = d.name + "/";
			return { value: base + label, label };
		}));
		return items.filter(item => item !== undefined);
	} catch {
		return null;
	}
}
