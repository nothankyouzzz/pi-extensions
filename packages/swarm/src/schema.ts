import { type Static, Type } from "typebox";

// A plain JSON string enum (not a union of literal schemas) for provider compatibility.
function StringEnum<const T extends string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

export const batchSize = 8;
export const messageSize = 4000;
const id = Type.String({ minLength: 1, maxLength: 33 });
const channel = Type.Optional(id);
const since = Type.Optional(Type.Integer({ minimum: 0, description: "Exclusive message ID in this team (reset after close)" }));
const strict = { additionalProperties: false };
const participant = {
	name: Type.Optional(id),
	op: Type.Optional(StringEnum(["subscribe", "unsubscribe", "list"])),
	channel,
};

export const workerSchema = Type.Object({
	action: StringEnum(["status", "channel", "task_list", "task_claim", "task_complete"]),
	task_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	...participant,
}, strict);

export const swarmSchema = Type.Object({
	...participant,
	action: StringEnum(["add", "status", "models", "model", "kill", "title", "channel", "close"]),
	brief: Type.Optional(Type.String({ maxLength: 8000, description: "Shared objective and constraints" })),
	n: Type.Optional(Type.Integer({ minimum: 1, maximum: batchSize })),
	tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 8000 }), {
		minItems: 1, maxItems: batchSize, description: "One private assignment per shard; implies n",
	})),
	model: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "For add, omit to use the user's worker default; override only on request. For model changes, specify a provider/model ID." })),
	agent: Type.Optional(id),
	workspace: Type.Optional(StringEnum(["inherit", "share", "branch"])),
	share_tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
		minItems: 1, maxItems: 40, uniqueItems: true, description: "Opt in to shared pi-tasks IDs. Workers may list these titles, claim a pending item and complete their own.",
	})),
	context_ids: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
		minItems: 1, maxItems: 8, uniqueItems: true, description: "Selected active-branch user/assistant entry IDs for add. Never combine with fork.",
	})),
	fork: Type.Optional(Type.Boolean({ description: "Copy coordinator session context on first start (default false)" })),
	title: Type.Optional(Type.String({ maxLength: 100 })),
	all: Type.Optional(Type.Boolean()),
	channels: Type.Optional(Type.Array(id, { maxItems: 16 })),
	op: Type.Optional(StringEnum(["create", "archive", "subscribe", "unsubscribe", "list"])),
	topic: Type.Optional(Type.String({ maxLength: 256 })),
	summary: Type.Optional(Type.String({ maxLength: 1000, description: "On close, return only in the result. On archive, post in that channel." })),
}, strict);

export const postSchema = Type.Object({
	message: Type.String({ minLength: 1, maxLength: messageSize }),
	channel,
	targets: Type.Optional(Type.Array(id, { maxItems: 16, description: "Also wake these names (public, not private)" })),
}, strict);

export const readSchema = Type.Object({
	id: Type.Optional(Type.Integer({ minimum: 1, description: "Exact board entry ID within this team. Use alone." })),
	channel, since,
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
	author: Type.Optional(id),
	mentions: Type.Optional(id),
	subscribed: Type.Optional(Type.Boolean()),
}, strict);

export const waitSchema = Type.Object({
	timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
	name: Type.Optional(id),
	names: Type.Optional(Type.Array(id, { minItems: 1, maxItems: 16 })),
	mode: Type.Optional(StringEnum(["any", "all"])),
	since, channel,
}, strict);

export type Management = Static<typeof swarmSchema>;
export type Post = Static<typeof postSchema>;
export type Read = Static<typeof readSchema>;
export type Wait = Static<typeof waitSchema>;
