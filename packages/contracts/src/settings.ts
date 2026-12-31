import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type Category = "context" | "workers" | "notifications" | "ui" | "shortcuts";
export interface Setting {
	key: string;
	label: string;
	description: string;
	value: string;
	/** Empty for an action such as a layout editor. */
	values?: readonly string[];
	fallback?: string;
	/** Separate focus scopes can safely reuse a key. */
	/** Editing changes the active tool set or other run-scoped state. */
	requiresIdle?: boolean;
	shortcut?: { scope: string; active: string };
	confirm?(value: string): string | undefined;
	apply(value: string, ctx: ExtensionCommandContext): void | Promise<void>;
}

/** The channel carries a discovery callback, not preference values or live contexts.
 * Request a fresh snapshot after each interaction. No singleton registry. */
export interface SettingsProvider {
	id: string;
	category: Category;
	items(ctx: ExtensionCommandContext): readonly Setting[];
}

export type OfferSettings = (source: SettingsProvider) => void;
