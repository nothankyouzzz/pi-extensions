import { realpath } from "node:fs/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadPins, pinName, pinsFile, savePins } from "./bookmarks.ts";
import { destination, directories } from "./paths.ts";
import { checkSource, inspect, prepare, previousDirectory } from "./transfer.ts";

const move = "Move · keep session ID, back up original";
const fork = "Fork · new session ID, keep both";
const usage = "Usage: /cd [<path>|-|--pin <name> [path]|--pins|--unpin <name>|--to <name>]";

function describe(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function option(input: string, flag: string) {
	if (input === flag) return "";
	return input.startsWith(flag) && /\s/.test(input[flag.length] ?? "") ? input.slice(flag.length).trim() : undefined;
}

export default function sessionCwd(pi: ExtensionAPI) {
	let cwd: string | undefined;
	let busy = false;
	let closed = false;
	pi.on("session_start", (_, ctx) => { cwd = ctx.cwd; });
	pi.on("session_shutdown", () => { closed = true; });

	async function change(args: string, ctx: ExtensionCommandContext) {
		const source = inspect(ctx.sessionManager);
		checkSource(ctx, source);
		const path = args.trim() || (await ctx.ui.input(`Working directory: ${ctx.cwd}`, "../project or ~/src/project"))?.trim();
		if (!path) return;
		const target = await destination(ctx.cwd, path, path === "-" ? previousDirectory(ctx.sessionManager) : undefined);
		if (source.header.cwd === ctx.cwd && target === await realpath(ctx.cwd).catch(() => ctx.cwd)) {
			ctx.ui.notify(`Already in ${target}`, "info");
			return;
		}

		const choice = await ctx.ui.select(
			`Switch to ${target}?\nThe full session tree will be available to the new project's extensions.`,
			source.canMove ? [move, fork, "Cancel"] : [fork, "Cancel"],
		);
		if (choice !== move && choice !== fork) return;
		checkSource(ctx, source);
		const copy = await prepare(source, target, choice === move ? "move" : "fork");
		try {
			if (await realpath(target) !== target) throw new Error("The target directory changed. Please retry.");
			checkSource(ctx, source);
			const result = await ctx.switchSession(copy.path, {
				withSession: async next => {
					// The old command context is stale now. Use only captured data.
					if (next.sessionManager.getSessionFile() !== copy.path || next.cwd !== target ||
						next.sessionManager.getSessionId() !== copy.id) {
						next.ui.notify("Unexpected destination. The original session was kept.", "warning");
						return;
					}
					try {
						copy.archive();
						next.ui.notify(`${choice === move ? "Moved" : "Forked"} session → ${next.cwd}`, "info");
					} catch (error) {
						next.ui.notify(`${describe(error)} Both session files were kept. Check /session before continuing.`, "warning");
					}
				},
			});
			if (result.cancelled) copy.discard();
		} catch (error) {
			// Once teardown starts Pi may already be using the new file.
			if (!closed) copy.discard();
			throw error;
		}
	}

	pi.registerCommand("cd", {
		description: "Move or fork this session into another directory (/cd <path>, /cd -, or use --pin/--pins/--unpin/--to)",
		getArgumentCompletions(prefix) {
			const input = prefix.trimStart();
			for (const flag of ["--to ", "--unpin "]) {
				if (!input.startsWith(flag)) continue;
				const partial = input.slice(flag.length);
				if (/\s/.test(partial)) return null;
				try {
					const names = Object.keys(loadPins()).filter(name => name.startsWith(partial)).sort((a, b) => a.localeCompare(b));
					if (!names.length || names.includes(partial)) return null;
					return names.map(name => ({ value: flag + name, label: name }));
				} catch {
					return null;
				}
			}
			if (/^--[a-z]*$/.test(input)) {
				const flags = ["--pin", "--pins", "--to", "--unpin"];
				return flags.includes(input) ? null : flags.filter(flag => flag.startsWith(input)).map(value => ({ value, label: value }));
			}
			return cwd ? directories(cwd, prefix) : null;
		},
		async handler(args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) throw new Error("/cd requires interactive Pi.");
			if (busy) return;
			busy = true;
			try {
				const input = args.trim();
				const pins = option(input, "--pins");
				if (pins !== undefined) {
					if (pins) throw new Error(usage);
					const entries = Object.entries(loadPins()).sort(([a], [b]) => a.localeCompare(b));
					ctx.ui.notify(entries.length
						? "Working directory bookmarks:\n" + entries.map(([name, path]) => `${name} → ${path}`).join("\n")
						: "No working directory bookmarks. Use /cd --pin <name> [path] to add one.", "info");
					return;
				}
				const unpin = option(input, "--unpin");
				if (unpin !== undefined) {
					if (!unpin) throw new Error(`Specify a bookmark name. ${usage}`);
					const name = pinName(unpin);
					const file = pinsFile();
					const saved = loadPins(file);
					if (!Object.hasOwn(saved, name)) throw new Error(`No bookmark named ${name}.`);
					delete saved[name];
					savePins(saved, file);
					ctx.ui.notify(`Removed working directory bookmark ${name}.`, "info");
					return;
				}
				const pin = option(input, "--pin");
				if (pin !== undefined) {
					const match = pin.match(/^(\S+)(?:\s+([\s\S]+))?$/);
					if (!match) throw new Error(`Specify a bookmark name. ${usage}`);
					const name = pinName(match[1]);
					const target = await destination(ctx.cwd, match[2]?.trim() || ".");
					const file = pinsFile();
					const saved = loadPins(file);
					saved[name] = target;
					savePins(saved, file);
					ctx.ui.notify(`Pinned working directory ${name} → ${target}`, "info");
					return;
				}
				const to = option(input, "--to");
				if (to !== undefined) {
					if (!to) throw new Error(`Specify a bookmark name. ${usage}`);
					const name = pinName(to);
					const saved = loadPins();
					if (!Object.hasOwn(saved, name)) throw new Error(`No bookmark named ${name}.`);
					await change(saved[name], ctx);
					return;
				}
				await change(input, ctx);
			} catch (error) {
				if (closed) throw error;
				ctx.ui.notify(`/cd: ${describe(error)}`, "error");
			} finally {
				busy = false;
			}
		},
	});
}
