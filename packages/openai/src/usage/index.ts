import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { choices, offerSettings, offOn } from "@nothankyouzzz/pi-kit/extension";
import { isWorker, statusPublisher } from "@nothankyouzzz/pi-contracts";
import { route, type Target } from "../routes.ts";
import { duration, remaining, showUsage } from "./panel.ts";
import { expires, quotaStore } from "./store.ts";

export function registerUsage(pi: ExtensionAPI) {
	const prefs = choices("usage", { trends: offOn });
	offerSettings(pi, { id: "usage", category: "ui", items: () => [
		prefs.item("trends", "Quota trends", "Show local comparisons when opening /usage. Press t to toggle in the viewer."),
	] });
	const publish = statusPublisher("usage");
	const store = quotaStore(render);
	let active: ExtensionContext | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function render() {
		clearTimeout(timer);
		const ctx = active;
		if (!ctx) return;
		const now = Date.now();
		const main = ctx.model && route(ctx.model) === "codex" ? store.get("codex") : undefined;
		const parts: string[] = [];
		let expiry = Infinity;
		if (main) {
			for (const window of main.windows) {
				if (!window.minutes) continue;
				const until = expires(main, window);
				if (until <= now) continue;
				expiry = Math.min(expiry, until);
				const text = `${duration(window.minutes)} ${remaining(window.left)}`;
				const color = window.left <= 5 ? "error" : "warning";
				parts.push(window.left <= 20 ? ctx.ui.theme.fg(color, text) : text);
			}
		}
		publish(ctx, ctx.model?.provider, parts.join(" · "));
		if (Number.isFinite(expiry)) timer = setTimeout(render, expiry - now).unref();
	}

	function select(ctx: ExtensionContext) {
		active = ctx.mode === "tui" && !isWorker() ? ctx : undefined;
		render();
	}
	pi.on("session_start", (_, ctx) => {
		store.clear();
		select(ctx);
	});
	pi.on("model_select", (_, ctx) => select(ctx));
	pi.on("session_shutdown", () => {
		store.clear();
		active = undefined;
	});
	pi.registerCommand("usage", {
		description: "Show account limits and session usage",
		handler: (_, ctx) => showUsage(ctx, store, prefs.get("trends") === "On"),
	});

	return {
		clear: store.clear,
		begin: (scope: string) => active ? store.begin(scope) : undefined,
		getUsage(model: Target) {
			if (active && route(model) === "codex") return store.snapshot();
		},
	};
}
