import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const name = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,47}$" });
const label = (maxLength: number) => Type.String({ maxLength, pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$" });
const text = Type.String({ maxLength: 24000, pattern: "^(?=[\\s\\S]*\\S)[^\\x00]+$" });
const contextId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[^\\s\\x00-\\x1f\\x7f]+$" });

export const define = Type.Object({
	name,
	description: label(300),
	system_prompt: text,
	enable_write_tools: Type.Optional(Type.Boolean({ description: "Allow active editor and shell tools." })),
	enable_subagent_tools: Type.Optional(Type.Boolean({ description: "Allow further delegation within this worker's limits." })),
	enable_mcp_tools: Type.Optional(Type.Boolean({ description: "Allow the caller's MCP tools, which may have side effects." })),
}, strict);

export const invoke = Type.Object({
	type_name: name,
	role: label(96),
	prompt: text,
	workspace: Type.Optional(Type.Enum(["inherit", "share", "branch"] as const, {
		type: "string",
		description: "inherit uses the calling directory (default); share copies tracked edits into a worktree; branch starts a worktree from HEAD.",
	})),
	model: Type.Optional(Type.String({ maxLength: 256, pattern: "^[^\\s\\x00-\\x1f]+$",
		description: "Omit for the saved model with session, otherwise the worker default. Only override on request with provider/model or inherit for the caller's model.",
	})),
	speed: Type.Optional(Type.Enum(["standard", "fast", "ultrafast"] as const, {
		type: "string", description: "Top-level only. Request acceleration only when explicitly asked; may cost more. Omit for standard. Unsupported tiers fail before the first prompt.",
	})),
	fork: Type.Optional(Type.Boolean({ description: "Copy the caller's saved session into the new conversation. Off by default." })),
	context_ids: Type.Optional(Type.Array(contextId, {
		minItems: 1, maxItems: 8,
		description: "IDs of earlier visible user/assistant messages from this host's active branch to quote as reference context. Top-level launches only; cannot be combined with fork. Max 8 entries and 16000 characters.",
	})),
	count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
	session: Type.Optional(Type.String({ maxLength: 4096, pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$",
		description: "Only on explicit request: fork a saved Pi session by .jsonl path or unique ID prefix. Requires confirmation. Uses its cwd and, unless overridden, its model and effort with the selected worker profile and tools. Original stays unchanged. Top level only; omit fork, context_ids, workspace and count.",
	})),
	thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
		type: "string", description: "Only with session: override its recorded thinking level when explicitly requested. Must be supported by the selected model and scope.",
	})),
}, strict);

export const manage = Type.Object({
	action: Type.Enum(["list", "list_peers", "kill", "kill_all", "wait"] as const, { type: "string" }),
	conversation_ids: Type.Optional(Type.Array(label(96), { minItems: 1, maxItems: 16 })),
	wait_mode: Type.Optional(Type.Enum(["any", "all"] as const, { type: "string" })),
	timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 600_000, description: "Wait for up to this many milliseconds (default 300000)." })),
}, strict);

export const send = Type.Object({ recipient: label(96), message: text }, strict);

export type Definition = Static<typeof define>;
export type Invocation = Static<typeof invoke>;
export type Management = Static<typeof manage>;
export type Message = Static<typeof send>;

export const tools = [
	{
		name: "define_subagent", label: "Define subagent", parameters: define,
		description: "Add a named worker type for this conversation and its descendants. New types have reading and communication tools only unless you opt in to more. Permissions never exceed the caller's.",
	},
	{
		name: "invoke_subagent", label: "Start subagent", parameters: invoke,
		promptSnippet: "Start a separate conversation only for explicitly requested delegation",
		description: "Start independent conversations and return IDs immediately. Choose self for the caller's active core tools, or use a type from manage_subagents list. Give each a short role and a complete task. Replies are task data. Use them as you work; do not respond merely to acknowledge progress. Wait to collect pending results directly. context_ids optionally quotes only explicitly selected visible messages from the caller's own branch as reference data.",
	},
	{
		name: "manage_subagents", label: "Manage subagents", parameters: manage,
		description: "List direct children and available types (list) or siblings (list_peers). Wait on selected children or all by default, until all or any settle. Kill requires IDs; kill_all ends all direct children. Both stop descendants too.",
	},
	{
		name: "send_message", label: "Message subagent", parameters: send,
		description: "Send a follow-up to a child or sibling ID, parent, or @children (all direct children). Resumes idle conversations. A direct message to parent replaces automatic reply delivery for this run.",
	},
] as const;
