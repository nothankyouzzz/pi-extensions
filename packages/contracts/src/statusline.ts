import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const prefix = "statusline:";
const valid = /^[a-z][a-z0-9._-]{0,63}$/;
type Publisher = Pick<ExtensionContext["ui"], "setStatus">;

/** Optional display values, scoped to Pi's current UI. No listeners or global registry. */
export const statusline = {
	isValidId: (id: string) => valid.test(id),
	publish(ctx: { ui: Publisher }, id: string, text?: string) {
		if (!valid.test(id)) throw new TypeError(`Invalid statusline component: ${id}`);
		ctx.ui.setStatus(prefix + id, text || undefined);
	},

	/** Separate opt-in components from ordinary extension notices. */
	read(entries: Iterable<readonly [string, string]>) {
		const components = new Map<string, string>();
		const notices: [string, string][] = [];
		for (const [key, text] of entries) {
			const id = key.startsWith(prefix) ? key.slice(prefix.length) : "";
			if (valid.test(id)) components.set(id, text);
			else notices.push([key, text]);
		}
		return { components, notices };
	},
};
