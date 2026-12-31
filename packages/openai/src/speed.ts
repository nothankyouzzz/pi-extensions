import { join } from "node:path";
import { isWorker, statusPublisher } from "@nothankyouzzz/pi-contracts";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { labels, tiers, type Speed } from "./capabilities.ts";
import { readPreferences, saveSpeed } from "./preferences.ts";
import { record, route, type ChatModel, type Target } from "./routes.ts";

type Advertised = (model: Target) => ReadonlySet<string> | undefined;

// Workers never register interactive commands, read preferences or publish UI
// state. The pool verifies this capability before submitting the first prompt.
function registerWorkerSpeed(pi: ExtensionAPI, advertised: Advertised) {
	const requested = process.env.PI_TEAM_ID && process.env.PI_WORKER_SPEED;
	const speed = requested === "fast" || requested === "ultrafast" ? requested : undefined;
	let active: ExtensionContext | undefined;
	if (speed) {
		pi.on("session_start", (_, ctx) => { if (ctx.mode === "rpc") active = ctx; });
		pi.on("session_shutdown", () => { active = undefined; });
	}
	function options(model: Target) {
		if (!active?.model || active.model.id !== model.id || !route(model) || route(active.model) !== route(model)) return;
		return tiers(model, advertised(model), route(model) === "openai" && active.modelRegistry.isUsingOAuth(active.model));
	}
	return {
		getSpeed(model: Target) {
			const available = options(model);
			if (speed && available?.[speed]) return { selected: speed, available: ["standard", ...Object.keys(available)] };
		},
		refresh() { /* Read the current catalog on every foreground request. */ },
		request(model: Target) {
			if (!speed) return;
			const ctx = active;
			return {
				apply(body: unknown) {
					const tier = ctx === active && options(model)?.[speed];
					if (!tier || !record(body) || body.model !== model.id) {
						throw new Error(`Worker speed ${speed} is unavailable for this request.`);
					}
					if ("service_tier" in body && body.service_tier !== tier) throw new Error("Conflicting worker service tier.");
					return { ...body, service_tier: tier };
				},
				observe() {},
			};
		},
	};
}

export function registerSpeed(pi: ExtensionAPI, advertised: Advertised) {
	if (isWorker()) return registerWorkerSpeed(pi, advertised);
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
		if (ctx.mode !== "tui") return;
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

	pi.on("session_start", (_, ctx) => {
		restore(ctx);
		if (!active) return;
		// Pi 1.12 has no command visibility hook. Keep explicit invocations
		// registered and filter only command-name suggestions, not arguments or files.
		ctx.ui.addAutocompleteProvider?.(current => ({
			triggerCharacters: current.triggerCharacters,
			applyCompletion: current.applyCompletion.bind(current),
			shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
			async getSuggestions(lines, row, col, options) {
				const result = await current.getSuggestions(lines, row, col, options);
				if (!result || options.signal.aborted || !active) return null;
				if (options.force || !/^\/\S*$/.test(result.prefix) || lines[row]?.slice(0, col).trimStart() !== result.prefix) return result;
				const supported = active.model ? selection(active, active.model).options : {};
				const visible = (name: string) => name !== "fast" && name !== "ultrafast" || !!supported[name];
				// Enter submits the first fuzzy match. Never turn a manually typed,
				// unavailable /fast into a billable /ultrafast toggle.
				if (!visible(result.prefix.slice(1))) return null;
				const items = result.items.filter(item => visible(item.value));
				return items.length ? { ...result, items } : null;
			},
		}));
	});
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
