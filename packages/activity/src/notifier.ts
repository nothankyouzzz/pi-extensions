import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import type { Activity } from "@nothankyouzzz/pi-contracts/activity";

export type AttentionState = "waiting" | "failed";
export type NoticeLevel = "warning" | "error";

export interface AttentionNotice {
	source: string;
	id: string;
	label: string;
	state: AttentionState;
}

const isAttention = (state: Activity["state"]): state is AttentionState => state === "waiting" || state === "failed";
const keyOf = (source: string, id: string) => `${source}\0${id}`;

function clip(text: string, limit: number) {
	const chars = Array.from(plainLine(text));
	return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

function describe(notice: AttentionNotice) {
	if (notice.source === "ui" && notice.state === "waiting") {
		if (notice.id === "prompt") return "Pi is waiting for your input.";
		if (notice.id === "question") return "Pi is waiting for your answer.";
	}
	const action = notice.state === "failed" ? "failed" : "needs action";
	return `${notice.source}: ${clip(notice.label, 60)} ${action}`;
}

/** One local toast for a burst of attention transitions. Details are never copied. */
export function noticeFor(notices: readonly AttentionNotice[]): { text: string; level: NoticeLevel } | undefined {
	if (!notices.length) return undefined;
	const level: NoticeLevel = notices.some(notice => notice.state === "failed") ? "error" : "warning";
	if (notices.length === 1) return { text: describe(notices[0]), level };
	const shown = notices.slice(0, 3).map(describe).join("; ");
	const extra = notices.length > 3 ? `; +${notices.length - 3} more` : "";
	return { text: `${notices.length} activities need attention: ${shown}${extra}`, level };
}

export interface NotifierOptions {
	delayMs?: number;
	notify?: (text: string, level: NoticeLevel, notices: readonly AttentionNotice[]) => boolean | void;
	/** Only called after the user explicitly opted into sound. */
	sound?: () => void;
}

/** Coalesces transitions into failed/waiting, cancelling a pending toast if resolved first. */
export class AttentionNotifier {
	private readonly pending = new Map<string, AttentionNotice>();
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly delayMs: number;
	private readonly send: NotifierOptions["notify"];
	private readonly sound: (() => void) | undefined;

	constructor(options: NotifierOptions = {}) {
		this.delayMs = options.delayMs ?? 350;
		this.send = options.notify;
		this.sound = options.sound;
	}

	observe(previous: Activity | undefined, next: Activity | undefined) {
		if (!next || !isAttention(next.state)) {
			if (next) this.cancel(next);
			else if (previous) this.cancel(previous);
			return;
		}
		const key = keyOf(next.source, next.id);
		if (previous && previous.state === next.state) {
			if (this.pending.has(key)) {
				this.pending.set(key, { source: next.source, id: next.id, label: next.label, state: next.state });
			}
			return;
		}
		this.pending.set(key, { source: next.source, id: next.id, label: next.label, state: next.state });
		if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), this.delayMs);
			this.timer.unref?.();
		}
	}

	cancel(activity: Pick<Activity, "source" | "id">) {
		this.pending.delete(keyOf(activity.source, activity.id));
		this.stopIfIdle();
	}

	reset() {
		this.pending.clear();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	flush() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const notices = [...this.pending.values()];
		this.pending.clear();
		const message = noticeFor(notices);
		if (!message || !this.send) return;
		if (this.send(message.text, message.level, notices) !== false) this.sound?.();
	}

	private stopIfIdle() {
		if (this.pending.size || !this.timer) return;
		clearTimeout(this.timer);
		this.timer = undefined;
	}
}
