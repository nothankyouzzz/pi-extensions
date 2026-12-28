import { realpath } from "node:fs/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { destination, directories } from "./paths.ts";
import { checkSource, inspect, prepare, previousDirectory } from "./transfer.ts";

const move = "Move · keep session ID, back up original";
const fork = "Fork · new session ID, keep both";

function describe(error: unknown) {
	return error instanceof Error ? error.message : String(error);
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
		description: "Move or fork this session into another directory (/cd <path> or /cd -)",
		getArgumentCompletions: prefix => cwd ? directories(cwd, prefix) : null,
		async handler(args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) throw new Error("/cd requires interactive Pi.");
			if (busy) return;
			busy = true;
			try {
				await change(args, ctx);
			} catch (error) {
				if (closed) throw error;
				ctx.ui.notify(`/cd: ${describe(error)}`, "error");
			} finally {
				busy = false;
			}
		},
	});
}
