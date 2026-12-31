import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";

const channel = "pi.activity.v1";
const states = ["running", "pending", "waiting", "done", "failed", "removed"] as const;

export interface Activity {
	source: string;
	id: string;
	label: string;
	state: typeof states[number];
	detail?: string;
	/** The publisher already delivered its own one-shot notice. */
	notified?: boolean;
}

const field = (value: string, limit: number) =>
	stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu, " ").trim().slice(0, limit);

function valid(data: unknown): data is Activity {
	if (!data || typeof data !== "object") return false;
	const e = data as Partial<Activity>;
	return typeof e.source === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(e.source)
		&& typeof e.id === "string" && e.id.length > 0 && e.id.length <= 128
		&& typeof e.label === "string" && (e.detail === undefined || typeof e.detail === "string")
		&& states.some(state => e.state === state);
}

// Project on both sides: publishers may have wider objects; not every
// participant on Pi's event bus uses this package.
function display(data: Activity): Activity {
	const { source, id, label, state, detail } = data;
	return { source, id: field(id, 128), label: field(label, 140), state,
		...(detail ? { detail: field(detail, 240) } : {}), ...(data.notified === true ? { notified: true } : {}) };
}

/** Send display metadata only, never prompts, tool payloads, logs or credentials. */
export function publishActivity(pi: Host, event: Activity) {
	if (valid(event)) pi.events.emit(channel, display(event));
}

// Control decisions ask owners directly. Undefined means absent or a legacy
// producer, not idle. A failing owner must not authorize work.
export type WorkSource = "jobs" | "loop" | "checks" | "goal" | "swarm" | "subagents";
export type WorkChannel = `pi.activity.v1:busy:${WorkSource}`;
export type ActivitySnapshot = (leaf: string | null) => readonly Activity[];
export type SnapshotChannel = `pi.activity.v1:snapshot:${string}`;

type Panel = (ctx: ExtensionCommandContext, id: string) => Promise<void>;

/** Only discover a handler on demand. Keep commands, transcripts and the
 * command context out of broadcast events. Pi owns listener teardown. */
export function offerActivityPanel(pi: Host, source: string, open: Panel) {
	return provide(pi, channel + ":panel:" + source, open);
}

export function findActivityPanel(pi: Host, source: string) {
	return discover<Panel>(pi, channel + ":panel:" + source);
}

/** The bus is local to this Pi runtime. No polling, persistent registry or model wake. */
export function watchActivity(pi: Host, receive: (event: Activity) => void) {
	return pi.events.on(channel, data => {
		if (valid(data)) receive({ detail: undefined, ...display(data) });
	});
}
