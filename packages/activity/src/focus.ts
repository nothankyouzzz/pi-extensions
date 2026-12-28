import type { ExtensionUIContext, TerminalInputHandler } from "@earendil-works/pi-coding-agent";

export type FocusState = "focused" | "unfocused" | "unknown";

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const ENABLE_FOCUS = "\x1b[?1004h";
const DISABLE_FOCUS = "\x1b[?1004l";

export interface FocusTrackerOptions {
	/** Interactive UI that provides Pi's raw terminal input listener. */
	ui?: Pick<ExtensionUIContext, "onTerminalInput">;
	/** Terminal writer, e.g. process.stdout.write, used to enable and restore focus reports. */
	write?: (data: string) => void;
	/** Optional fallback probe for terminals that do not report focus. */
	probe?: () => Promise<boolean | undefined>;
	/** Called only when a terminal focus report changes the state. */
	onChange?: (focused: boolean) => void;
}

export interface FocusTracker {
	readonly state: FocusState;
	isFocused(): Promise<boolean | undefined>;
	dispose(): void;
}

/** Reusable focus listener for Pi extensions. It consumes only DEC 1004 focus reports. */
export function createFocusTracker(options: FocusTrackerOptions): FocusTracker {
	let state: FocusState = "unknown";
	let disposed = false;
	let unsubscribe: (() => void) | undefined;
	const write = options.write;
	if (write) write(ENABLE_FOCUS);

	function set(next: "focused" | "unfocused") {
		if (state === next) return;
		state = next;
		try {
			options.onChange?.(next === "focused");
		} catch {
			// A listener must not break terminal input handling.
		}
	}

	const handler: TerminalInputHandler = (data) => {
		if (data === FOCUS_IN) {
			set("focused");
			return { consume: true };
		}
		if (data === FOCUS_OUT) {
			set("unfocused");
			return { consume: true };
		}
		return undefined;
	};
	if (typeof options.ui?.onTerminalInput === "function") {
		unsubscribe = options.ui.onTerminalInput(handler);
	}

	return {
		get state() {
			return state;
		},
		async isFocused() {
			if (disposed) return undefined;
			if (state === "focused") return true;
			if (state === "unfocused") return false;
			if (!options.probe) return undefined;
			try {
				return await options.probe();
			} catch {
				return undefined;
			}
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			unsubscribe?.();
			unsubscribe = undefined;
			if (write) write(DISABLE_FOCUS);
		},
	};
}
