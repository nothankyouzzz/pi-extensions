import { discover, provide, type Host } from "./service.js";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const channel = "pi.check-runner.v1";

export interface CheckResult {
	status: "done" | "stopped" | "failed" | "timed_out";
	exitCode: number | null;
}

export interface CheckRun {
	id: string;
	finished: Promise<CheckResult | undefined>;
}

// Jobs owns approval and cleanup. The caller captures the workspace only
// after consent. Neither the command nor the resulting evidence is broadcast.
export type CheckRunner = (ctx: ExtensionCommandContext, command: string,
	beforeStart: () => Promise<void>) => Promise<CheckRun | undefined>;

export function offerCheckRunner(pi: Host, run: CheckRunner) {
	return provide(pi, channel, run);
}

export function checkRunner(pi: Host) {
	return discover<CheckRunner>(pi, channel);
}
