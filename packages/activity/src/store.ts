import type { Activity } from "@nothankyouzzz/pi-contracts/activity";

export const MAX_ACTIVITIES = 200;

/** Display metadata plus the in-memory order of its latest update. */
export interface StoredActivity extends Activity {
	readonly order: number;
}

export interface ActivityChange {
	readonly previous?: StoredActivity;
	readonly entry?: StoredActivity;
	readonly changed: boolean;
}

type Listener = () => void;

const keyOf = (source: string, id: string) => `${source}\0${id}`;

/** Session-local dedupe by source/id. Updating an entry makes it newest; removed deletes it. */
export class ActivityStore {
	private readonly entries = new Map<string, StoredActivity>();
	private readonly listeners = new Set<Listener>();
	private sequence = 0;
	readonly capacity: number;

	constructor(capacity = MAX_ACTIVITIES) {
		if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Activity capacity must be a positive integer.");
		this.capacity = capacity;
	}

	get size() {
		return this.entries.size;
	}

	record(event: Activity): ActivityChange {
		const key = keyOf(event.source, event.id);
		const previous = this.entries.get(key);
		if (event.state === "removed") {
			if (!previous) return { changed: false };
			this.entries.delete(key);
			this.emit();
			return { previous, changed: true };
		}
		if (previous && previous.label === event.label && previous.state === event.state && previous.detail === event.detail) {
			return { previous, entry: previous, changed: false };
		}
		this.entries.delete(key);
		const entry: StoredActivity = {
			source: event.source,
			id: event.id,
			label: event.label,
			state: event.state,
			...(event.detail ? { detail: event.detail } : {}),
			order: ++this.sequence,
		};
		this.entries.set(key, entry);
		while (this.entries.size > this.capacity) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		this.emit();
		return { previous, entry, changed: true };
	}

	/** Newest update first. Each snapshot is a detached copy. */
	list(source?: string): StoredActivity[] {
		const result: StoredActivity[] = [];
		for (const entry of this.entries.values()) {
			if (!source || entry.source === source) result.push({ ...entry });
		}
		return result.reverse();
	}

	sources(): string[] {
		const names = new Set<string>();
		for (const entry of this.entries.values()) names.add(entry.source);
		return [...names].sort();
	}

	clear(): boolean {
		if (!this.entries.size) return false;
		this.entries.clear();
		this.emit();
		return true;
	}

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private emit() {
		for (const listener of [...this.listeners]) listener();
	}
}
