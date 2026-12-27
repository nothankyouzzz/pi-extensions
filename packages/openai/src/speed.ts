import { join } from "node:path";
import { isWorker, statusPublisher } from "@nothankyouzzz/pi-contracts";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { labels, tiers, type Speed } from "./capabilities.ts";
import { readPreferences, saveSpeed } from "./preferences.ts";
import { record, route, type ChatModel, type Target } from "./routes.ts";

export function registerSpeed(pi: ExtensionAPI, advertised: (model: Target) => ReadonlySet<string> | undefined) {
	const path = join(getAgentDir(), "speed.json");
	const publish = statusPublisher("speed");
	let active: ExtensionContext | undefined;
	let activeKey: string | undefined;
	let speed: Speed = "standard";
	let delivery = "";
	let generation = 0;

	function selection(ctx: ExtensionContext, model: ChatModel) {
		const siwc = route(model) === "openai" && ctx.modelRegistry.isUsingOAuth(model);
		const key = `${siwc ? "openai:siwc" : model.provider}/${model.id}`;
		return { key, options: tiers(model, advertised(model), siwc) };
	}

	function restore(ctx: ExtensionContext, model = ctx.model) {
		if (ctx.mode !== "tui" || isWorker()) return;
		active = ctx;
		generation++;
		delivery = "";
		speed = "standard";
		activeKey = undefined;
		if (model && route(model)) {
			const { key, options } = selection(ctx, model);
			activeKey = key;
			try {
				const saved = readPreferences(path)[key];
				if ((saved === "fast" || saved === "ultrafast") && options[saved]) speed = saved;
			} catch {
				ctx.ui.notify("Could not read speed.json. Using standard speed.", "warning");
			}
		}
		publish(ctx, model?.provider, speed === "standard" ? undefined : speed);
	}

	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("model_select", ({ model }, ctx) => restore(ctx, model));
	pi.on("session_shutdown", () => {
		if (active) publish(active, undefined);
		active = undefined;
		generation++;
	});

	for (const command of ["speed", "fast", "ultrafast"] as const) {
		pi.registerCommand(command, {
			description: command === "speed" ? "Select response speed" : `Toggle ${command} mode`,
			async handler(_, ctx) {
				const model = ctx.model;
				if (ctx.mode !== "tui" || !model || !active) return;
				const { key, options } = selection(ctx, model);
				if (!Object.keys(options).length || (command !== "speed" && !options[command])) {
					const feature = command === "speed" ? "Speed selection" : `${labels[command]} mode`;
					return ctx.ui.notify(`${feature} is unavailable for ${key}.`, "info");
				}
				let next: Speed | undefined;
				if (command === "speed") {
					const choices = (["standard", "fast", "ultrafast"] as const).filter(s => s === "standard" || options[s]);
					const title = ["Response speed", speed, delivery].filter(Boolean).join(" · ");
					const choice = await ctx.ui.select(title, choices.map(s => labels[s]));
					next = choices.find(s => labels[s] === choice);
					if (!next || next === speed) return;
				} else next = command === speed ? "standard" : command;
				if (key !== activeKey) return;
				try {
					saveSpeed(path, key, next);
				} catch (error) {
					ctx.ui.notify(`Could not save speed: ${(error as NodeJS.ErrnoException).code ?? "check speed.json"}`, "error");
					return;
				}
				restore(ctx, model);
			},
		});
	}

	pi.on("message_end", ({ message }, ctx) => {
		if (!active || speed === "standard" || message.role !== "assistant" || message.provider !== ctx.model?.provider ||
			message.model !== ctx.model.id) return;
		if (message.stopReason === "error") {
			delivery = "request failed";
			if (/service[_ -]?tier|ultrafast|fast mode|priority/i.test(message.errorMessage ?? "")) {
				ctx.ui.notify(`Check access to ${labels[speed]} mode or switch to Standard with /speed.`, "warning");
			}
		} else if (delivery === "requested") delivery = "unconfirmed";
	});

	function currentOptions(model: Target) {
		if (!active?.model || active.mode !== "tui" || model.id !== active.model.id ||
			!route(model) || route(active.model) !== route(model)) return;
		const { key, options } = selection(active, active.model);
		if (key === activeKey) return options;
	}

	return {
		getSpeed(model: Target) {
			const options = currentOptions(model);
			if (!options) return;
			return { selected: speed, available: ["standard", ...Object.keys(options)], delivery: delivery || undefined };
		},
		refresh(provider: string) {
			if (active?.model?.provider === provider) restore(active);
		},
		// One observer per foreground request. Never subscribe the whole agent to token events.
		request(model: Target) {
			const tier = speed !== "standard" && currentOptions(model)?.[speed];
			if (!tier) return;
			const version = ++generation;
			let requested = false;
			return {
				apply(body: unknown) {
					if (version !== generation || !record(body) || body.model !== model.id) return;
					if ("service_tier" in body) {
						delivery = "existing tier preserved";
						return;
					}
					delivery = "requested";
					requested = true;
					return { ...body, service_tier: tier };
				},
				observe(data: unknown) {
					if (!requested || version !== generation || !record(data) ||
						(data.type !== "response.completed" && data.type !== "response.done")) return;
					const actual = record(data.response) && data.response.service_tier;
					const confirmed = actual === tier || (speed === "fast" && (actual === "priority" || actual === "fast"));
					if (confirmed) delivery = "confirmed";
					else if (typeof actual === "string" && /^[a-z_]{1,20}$/.test(actual)) delivery = `server: ${actual}`;
					else delivery = "unconfirmed";
				},
			};
		},
	};
}
