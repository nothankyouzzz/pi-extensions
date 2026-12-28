export const ACTIONS = ["allow", "ask", "deny"] as const;
export const SCOPES = ["session", "project"] as const;
export type PermissionAction = (typeof ACTIONS)[number];
export type PermissionScope = (typeof SCOPES)[number];
export interface PermissionRule {
	readonly tool: string;
	readonly action: PermissionAction;
	readonly scope: PermissionScope;
	readonly reason?: string;
}
export interface RuleSet { readonly session?: readonly PermissionRule[]; readonly project?: readonly PermissionRule[] }
export interface PermissionDecision { readonly action: PermissionAction; readonly rule?: PermissionRule; readonly reason: string }
export interface HostPolicy {
	evaluate(toolName: string): PermissionDecision;
	rules(scope?: PermissionScope): PermissionRule[];
	add(scope: PermissionScope, tool: string, action: PermissionAction, reason?: string): PermissionRule;
	remove(scope: PermissionScope, tool: string): boolean;
	replace(scope: PermissionScope, rules: readonly PermissionRule[]): void;
}
export type PermissionCommand =
	| { kind: "list" }
	| { kind: "help" }
	| { kind: "add"; action: PermissionAction; tool: string; scope: PermissionScope; reason?: string }
	| { kind: "remove"; tool: string; scope: PermissionScope };
export type BlockOutcome = "deny" | "declined" | "unavailable" | "stale" | "aborted" | "broken-project";

export const PROJECT_FILE = "permissions.json";
export const MAX_RULES = 100;
export const USAGE = "/permissions [list | add <allow|ask|deny> <tool> [session|project] [reason] | remove <tool> [session|project]]";
const MAX_REASON = 200;
const toolPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const controlChars = /[\x00-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function fields(value: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${where} must be an object.`);
	if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`Unknown field in ${where}.`);
	return value;
}

function oneOf<T extends string>(value: unknown, values: readonly T[], label: string): T {
	if (typeof value !== "string" || !values.includes(value as T)) throw new Error(`${label} must be one of: ${values.join(", ")}.`);
	return value as T;
}

export function checkToolName(value: unknown): string {
	if (typeof value !== "string" || !toolPattern.test(value)) throw new Error("Tool must be an exact name (letters, digits, _ . : -; no patterns or spaces).");
	return value;
}

export function checkReason(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error("Reason must be text.");
	const reason = value.trim();
	if (!reason) return undefined;
	if (reason.length > MAX_REASON) throw new Error(`Reason must be at most ${MAX_REASON} characters.`);
	if (controlChars.test(reason)) throw new Error("Reason must be one line without control characters.");
	return reason;
}

const checkAction = (value: unknown) => oneOf(value, ACTIONS, "Action");
const checkScope = (value: unknown) => oneOf(value, SCOPES, "Scope");

export function makeRule(scope: PermissionScope, tool: unknown, action: unknown, reason?: unknown): PermissionRule {
	const clean = checkReason(reason);
	return Object.freeze({ scope: checkScope(scope), tool: checkToolName(tool), action: checkAction(action), ...(clean ? { reason: clean } : {}) });
}

export function parseProjectFile(value: unknown): PermissionRule[] {
	if (value === undefined) return [];
	const root = fields(value, ["version", "rules"], "project permissions file");
	if (root.version !== 1) throw new Error("Project permissions version must be 1.");
	if (!Array.isArray(root.rules)) throw new Error("Project permissions rules must be an array.");
	if (root.rules.length > MAX_RULES) throw new Error(`At most ${MAX_RULES} project rules are supported.`);
	const seen = new Set<string>();
	return root.rules.map(item => {
		const raw = fields(item, ["tool", "action", "reason"], "rule");
		const rule = makeRule("project", raw.tool, raw.action, raw.reason);
		if (seen.has(rule.tool)) throw new Error(`Duplicate rule for tool "${rule.tool}".`);
		seen.add(rule.tool);
		return rule;
	});
}

export function serializeProjectFile(rules: readonly PermissionRule[]) {
	return {
		version: 1 as const,
		rules: rules.filter(rule => rule.scope === "project").map(rule => ({
			tool: rule.tool, action: rule.action, ...(rule.reason ? { reason: rule.reason } : {}),
		})),
	};
}

const safeTool = (name: string) => name.replace(controlChars, "?").slice(0, 80);
export const describeRule = (rule: PermissionRule) =>
	`Matched ${rule.action} rule for tool "${safeTool(rule.tool)}" (${rule.scope} scope)` + (rule.reason ? `: ${rule.reason}` : "") + ".";
const noRule = (toolName: string): PermissionDecision => ({
	action: "allow", reason: `No permission rule matched tool "${safeTool(toolName)}". Normal Pi checks apply.`,
});

export function resolveRule(rules: RuleSet, toolName: string): PermissionRule | undefined {
	return rules.session?.find(rule => rule.tool === toolName) ?? rules.project?.find(rule => rule.tool === toolName);
}

/** Pure snapshot for shared host code such as scheduled runs. */
export function evaluatePermission(rules: RuleSet, toolName: string): PermissionDecision {
	const rule = resolveRule(rules, toolName);
	return rule ? { action: rule.action, rule, reason: describeRule(rule) } : noRule(toolName);
}

export function blockReason(decision: PermissionDecision, outcome: BlockOutcome, detail?: string): string {
	const rule = decision.rule ? describeRule(decision.rule) : decision.reason;
	switch (outcome) {
		case "deny": return `Blocked by permissions: ${rule}`;
		case "declined": return `Blocked by permissions: approval was declined. ${rule}`;
		case "unavailable": return `Blocked by permissions: interactive approval is unavailable in this noninteractive session. ${rule}`;
		case "stale": return `Blocked by permissions: the session changed while approval was pending. ${rule}`;
		case "aborted": return `Blocked by permissions: approval was cancelled. ${rule}`;
		case "broken-project": return `Blocked by permissions: project rules could not be loaded (${detail ?? "invalid file"}). Fix or remove the file. ${rule}`;
	}
}

export function createHostPolicy(initial: RuleSet = {}): HostPolicy {
	let session = new Map<string, PermissionRule>();
	let project = new Map<string, PermissionRule>();
	const current = (scope: PermissionScope) => scope === "session" ? session : project;
	const put = (map: Map<string, PermissionRule>, rule: PermissionRule) => {
		if (!map.has(rule.tool) && map.size >= MAX_RULES) throw new Error(`At most ${MAX_RULES} ${rule.scope} rules are supported.`);
		map.set(rule.tool, rule);
	};
	const replace = (scope: PermissionScope, rules: readonly PermissionRule[]) => {
		const next = new Map<string, PermissionRule>();
		for (const item of rules) {
			const rule = makeRule(scope, item.tool, item.action, item.reason);
			if (next.has(rule.tool)) throw new Error(`Duplicate rule for tool "${rule.tool}".`);
			put(next, rule);
		}
		if (scope === "session") session = next;
		else project = next;
	};
	replace("session", initial.session ?? []);
	replace("project", initial.project ?? []);
	return {
		evaluate: toolName => {
			const rule = session.get(toolName) ?? project.get(toolName);
			return rule ? { action: rule.action, rule, reason: describeRule(rule) } : noRule(toolName);
		},
		rules: scope => scope ? [...current(scope).values()] : [...session.values(), ...project.values()],
		add: (scope, tool, action, reason) => {
			const rule = makeRule(scope, tool, action, reason);
			put(current(rule.scope), rule);
			return rule;
		},
		remove: (scope, tool) => current(checkScope(scope)).delete(checkToolName(tool)),
		replace,
	};
}

export function parseCommand(args: string): PermissionCommand {
	const text = args.trim();
	if (!text || text === "list") return { kind: "list" };
	if (text === "help") return { kind: "help" };
	const [verbToken] = text.split(/\s+/, 1);
	const verb = verbToken!.toLowerCase();
	const rest = text.slice(verbToken!.length).trim();
	if (verb === "add") {
		const match = /^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
		if (!match) throw new Error(`Invalid add. ${USAGE}`);
		const action = checkAction(match[1]!.toLowerCase());
		const tool = checkToolName(match[2]!);
		let scope: PermissionScope = "session";
		let reasonInput = match[3]?.trim();
		if (reasonInput) {
			const first = /^(\S+)(?:\s+([\s\S]+))?$/.exec(reasonInput)!;
			const word = first[1]!.toLowerCase();
			if (word === "session" || word === "project") {
				scope = word;
				reasonInput = first[2];
			}
		}
		const reason = checkReason(reasonInput);
		return { kind: "add", action, tool, scope, ...(reason ? { reason } : {}) };
	}
	if (verb === "remove" || verb === "rm") {
		const match = /^(\S+)(?:\s+(\S+))?$/.exec(rest);
		if (!match) throw new Error(`Invalid remove. ${USAGE}`);
		return { kind: "remove", tool: checkToolName(match[1]!), scope: match[2] ? checkScope(match[2]!.toLowerCase()) : "session" };
	}
	if (verb === "list") throw new Error(`List takes no arguments. ${USAGE}`);
	throw new Error(`Unknown permissions subcommand. ${USAGE}`);
}
