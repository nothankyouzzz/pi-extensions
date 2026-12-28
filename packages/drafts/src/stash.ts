export const MAX_DRAFTS = 20;
export const MAX_DRAFT_CHARS = 50_000;
export const IMAGE_MARKER = /\[image #\d+\]/;

export interface Draft { readonly id: string; readonly text: string; }
export type DraftError = "empty" | "image" | "too-large" | "full" | "missing";
export type DraftAddResult = { ok: true; draft: Draft } | { ok: false; error: DraftError };
export type DraftSwitchResult = { ok: true; text: string; stashedCurrent: boolean } | { ok: false; error: DraftError };

/** Clipboard placeholders only work while the clipboard extension still owns
 * their attachment. A text-only stash cannot preserve that map, so reject them. */
export function draftError(text: string): DraftError | undefined {
	if (!text.length) return "empty";
	if (IMAGE_MARKER.test(text)) return "image";
	if (text.length > MAX_DRAFT_CHARS) return "too-large";
	return;
}

export function draftErrorMessage(error: DraftError): string {
	switch (error) {
		case "empty": return "Draft is empty.";
		case "image": return "Draft contains an image placeholder ([image #N]). Send it or remove the placeholder first.";
		case "too-large": return `Draft is too large to stash (limit ${MAX_DRAFT_CHARS} characters).`;
		case "full": return `Draft stash is full (${MAX_DRAFTS} drafts). Remove one in /drafts first.`;
		case "missing": return "Draft is no longer available.";
	}
}

/** Memory-only, newest first. Every operation validates before replacing state. */
export class DraftStash {
	private items: Draft[] = [];
	private nextId = 1;

	get size() { return this.items.length; }
	list(): readonly Draft[] { return this.items; }
	get(id: string) { return this.items.find(draft => draft.id === id); }
	latest() { return this.items[0]; }
	snapshot() { return [...this.items]; }
	restore(items: readonly Draft[]) { this.items = [...items]; }
	clear() { this.items = []; }

	add(text: string): DraftAddResult {
		const error = draftError(text);
		if (error) return { ok: false, error };
		// Stashing identical text again moves it to the newest position.
		const duplicate = this.items.find(draft => draft.text === text);
		const remaining = duplicate ? this.items.filter(draft => draft.id !== duplicate.id) : this.items;
		if (remaining.length >= MAX_DRAFTS) return { ok: false, error: "full" };
		const draft: Draft = { id: `d${this.nextId++}`, text };
		this.items = [draft, ...remaining];
		return { ok: true, draft };
	}

	remove(id: string) {
		const removed = this.get(id);
		if (removed) this.items = this.items.filter(draft => draft.id !== id);
		return removed;
	}

	/** Replace the selected draft with the active editor text, preserving the
	 * active text as a new draft unless it is empty or identical. */
	switchDraft(id: string, currentText: string): DraftSwitchResult {
		const selected = this.get(id);
		if (!selected) return { ok: false, error: "missing" };
		const remaining = this.items.filter(draft => draft.id !== id);
		const keepCurrent = currentText.length > 0 && currentText !== selected.text;
		if (!keepCurrent) {
			this.items = remaining;
			return { ok: true, text: selected.text, stashedCurrent: false };
		}
		const error = draftError(currentText);
		if (error) return { ok: false, error };
		const duplicate = remaining.findIndex(draft => draft.text === currentText);
		const withoutDuplicate = duplicate >= 0 ? remaining.filter((_, index) => index !== duplicate) : remaining;
		if (withoutDuplicate.length >= MAX_DRAFTS) return { ok: false, error: "full" };
		const draft: Draft = { id: `d${this.nextId++}`, text: currentText };
		this.items = [draft, ...withoutDuplicate];
		return { ok: true, text: selected.text, stashedCurrent: true };
	}
}
