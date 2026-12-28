import { join } from "node:path";
import {
	CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isWorker } from "@nothankyouzzz/pi-contracts";
import { readPreferencesFile, writePreferencesFile } from "@nothankyouzzz/pi-contracts/preferences";
import { showError, plainLine } from "@nothankyouzzz/pi-kit/extension";
import {
	PROJECT_FILE, USAGE, blockReason, createHostPolicy, describeRule, parseCommand,
	parseProjectFile, serializeProjectFile, type PermissionRule, type PermissionScope,
} from "./policy.ts";

export * from "./policy.ts";

export const JOB_PERMISSION_CHANNEL = "pi.job-permission.v1";
export const SCHEDULED_JOB_TOOL = "monitor_start";
export interface JobPermissionDecision { decision: "allow" | "ask" | "deny"; reason: string }

const HELP = [
	USAGE,
	"  /permissions list                         Show session and project rules",
	"  /permissions add <action> <tool> [scope] [reason]",
	"  /permissions remove <tool> [scope]",
	"Actions: allow, ask, deny. Scopes: session (default), project.",
	"Exact tool names only. Rules filter Pi tool calls; they are not OS isolation.",
	"Project rules are read only for a trusted project and written only by add/remove.",
].join("\n");

function messageOf(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function trusted(ctx: Pick<ExtensionContext, "isProjectTrusted">) {
	try {
		return typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
	} catch {
		return false;
	}
}

function say(ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui">, text: string, level: "info" | "warning" | "error" = "info") {
	const safe = text.split(/\r?\n/).map(plainLine).join("\n");
	if (ctx.hasUI) ctx.ui.notify(safe, level);
	else if (ctx.mode === "print" && level === "info") process.stdout.write(safe + "\n");
	else process.stderr.write(safe + "\n");
}

export default function permissions(pi: ExtensionAPI) {
	const policy = createHostPolicy();
	let projectError: string | undefined;
	let epoch = 0;

	const projectPath = (ctx: ExtensionContext) => join(ctx.cwd, CONFIG_DIR_NAME, PROJECT_FILE);
	const displayProject = join(CONFIG_DIR_NAME, PROJECT_FILE);

	function reloadProject(ctx: ExtensionContext) {
		policy.replace("project", []);
		projectError = undefined;
		if (!trusted(ctx)) return;
		let value: unknown;
		try {
			value = readPreferencesFile(projectPath(ctx));
		} catch (error) {
			projectError = error instanceof SyntaxError ? "invalid JSON" : "cannot read file";
			return;
		}
		try {
			policy.replace("project", parseProjectFile(value));
		} catch (error) {
			projectError = (plainLine(messageOf(error)).slice(0, 200) || "invalid permissions file").trim();
		}
	}

	function reset() {
		epoch++;
		projectError = undefined;
		policy.replace("session", []);
		policy.replace("project", []);
	}

	function writeProject(ctx: ExtensionContext, previous: readonly PermissionRule[]) {
		const path = projectPath(ctx);
		try {
			writePreferencesFile(path, serializeProjectFile(policy.rules("project")));
		} catch (error) {
			policy.replace("project", previous);
			throw error;
		}
	}

	function projectRefusal(ctx: Pick<ExtensionContext, "isProjectTrusted">) {
		if (!trusted(ctx)) return { level: "warning" as const, text: "Project rules require a trusted project. Trust this project first, or use session scope." };
		if (projectError) return { level: "error" as const, text: `Fix or remove ${displayProject} before editing project rules: ${projectError}` };
		return undefined;
	}

	function listRules(ctx: ExtensionCommandContext) {
		const lines = ["Permission rules (exact tool names; filters only, not OS isolation)."];
		const render = (scope: PermissionScope) => {
			const rules = policy.rules(scope).sort((a, b) => a.tool.localeCompare(b.tool));
			if (!rules.length) return ["  (none)"];
			return rules.map(rule => `  ${rule.tool} ${rule.action}${rule.reason ? ` — ${rule.reason}` : ""}`);
		};
		lines.push("Session rules:", ...render("session"));
		if (!trusted(ctx)) lines.push("Project rules (ignored until this project is trusted):");
		else if (projectError) lines.push(`Project rules (unavailable: ${projectError}):`);
		else lines.push("Project rules (trusted):");
		if (!trusted(ctx) || projectError) lines.push("  (not loaded)");
		else lines.push(...render("project"));
		say(ctx, lines.join("\n"), "info");
	}

	// Applied in every process that loads the extension, including workers.
	pi.on("tool_call", async (event, ctx) => {
		const decision = policy.evaluate(event.toolName);
		if (!decision.rule && projectError) return { block: true, reason: blockReason(decision, "broken-project", `${displayProject}: ${projectError}`) };
		if (decision.action === "allow") return undefined;
		if (decision.action === "deny") return { block: true, reason: blockReason(decision, "deny") };
		const { signal, cwd } = ctx;
		if (signal?.aborted) return { block: true, reason: blockReason(decision, "aborted") };
		// Workers, print, JSON and RPC hosts cannot obtain a trusted interactive decision here.
		if (isWorker() || ctx.mode !== "tui" || !ctx.hasUI) return { block: true, reason: blockReason(decision, "unavailable") };
		const token = epoch;
		let approved = false;
		try {
			approved = await ctx.ui.confirm(
				`Allow tool "${decision.rule!.tool}"?`,
				`${describeRule(decision.rule!)}\n\nAllow this one call? No new rule is saved.`,
				{ signal },
			);
		} catch {
			approved = false;
		}
		if (token !== epoch || ctx.cwd !== cwd) return { block: true, reason: blockReason(decision, "stale") };
		if (signal?.aborted) return { block: true, reason: blockReason(decision, "aborted") };
		if (!approved) return { block: true, reason: blockReason(decision, "declined") };
		// Consent is for the rule shown, not a later replacement.
		reloadProject(ctx);
		const latest = policy.evaluate(event.toolName);
		if (latest.action === "deny") return { block: true, reason: blockReason(latest, "deny") };
		if (latest.reason !== decision.reason) return { block: true, reason: "Permissions changed during approval. Retry the tool call." };
	});

	pi.on("session_start", (_event, ctx) => {
		reset();
		reloadProject(ctx);
		if (projectError && !isWorker() && ctx.hasUI) {
			say(ctx, `${displayProject} could not be loaded: ${projectError}`, "warning");
		}
	});
	pi.on("session_tree", () => { epoch++; });
	pi.on("session_shutdown", reset);

	// Synchronous read-only check for scheduled shell jobs. The scheduler still
	// requires its own explicit approval for every batch.
	function checkMonitorStart(ctx: ExtensionContext): JobPermissionDecision {
		reloadProject(ctx);
		const decision = policy.evaluate(SCHEDULED_JOB_TOOL);
		if (!decision.rule && projectError) {
			return { decision: "deny", reason: blockReason(decision, "broken-project", `${displayProject}: ${projectError}`) };
		}
		if (!decision.rule) return { decision: "allow", reason: "No explicit rule" };
		return { decision: decision.action, reason: describeRule(decision.rule) };
	}
	pi.events.on(JOB_PERMISSION_CHANNEL, receive => {
		if (typeof receive === "function") receive(checkMonitorStart);
	});

	if (isWorker()) return;

	pi.registerCommand("permissions", {
		description: "List or edit scoped allow/ask/deny rules for exact tool names (/permissions help)",
		async handler(args, ctx) {
			let parsed;
			try {
				parsed = parseCommand(args);
			} catch (error) {
				return say(ctx, messageOf(error), "error");
			}
			if (parsed.kind === "help") return say(ctx, HELP);
			reloadProject(ctx);
			try {
				if (parsed.kind === "list") return listRules(ctx);
				if (parsed.kind === "add") {
					const { scope, tool, action, reason } = parsed;
					if (scope === "project") {
						const refusal = projectRefusal(ctx);
						if (refusal) return say(ctx, refusal.text, refusal.level);
						const previous = policy.rules("project");
						policy.add(scope, tool, action, reason);
						writeProject(ctx, previous);
					} else policy.add(scope, tool, action, reason);
					return say(ctx, `Added ${scope} ${action} rule for tool "${tool}"${reason ? ` — ${reason}` : ""}.`, "info");
				}
				const { scope, tool } = parsed;
				if (scope === "project") {
					const refusal = projectRefusal(ctx);
					if (refusal) return say(ctx, refusal.text, refusal.level);
					const previous = policy.rules("project");
					if (!policy.remove(scope, tool)) return say(ctx, `No project rule for tool "${tool}".`, "warning");
					writeProject(ctx, previous);
				} else if (!policy.remove(scope, tool)) return say(ctx, `No session rule for tool "${tool}".`, "warning");
				return say(ctx, `Removed ${scope} rule for tool "${tool}".`, "info");
			} catch (error) {
				if (ctx.mode === "tui" && ctx.hasUI && "scope" in parsed && parsed.scope === "project") {
					return showError(ctx, { title: "Permissions unchanged", summary: "Could not save project permission rules.",
						recovery: "Check .pi/permissions.json and its directory permissions, then retry /permissions.", error });
				}
				return say(ctx, `Permissions: ${messageOf(error)}`, "error");
			}
		},
	});
}
