import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { release as osRelease } from "node:os";

export const DESKTOP_MESSAGES = {
	attention: "Waiting for your input",
	failed: "Pi request failed",
	finished: "Pi reply ready",
	job_done: "Watched job finished",
	job_failed: "Watched job failed",
	job_timed_out: "Watched job timed out",
	job_matched: "Watched output matched",
	test: "Pi notification test",
} as const;
export type DesktopNoticeKind = keyof typeof DESKTOP_MESSAGES;
export type DesktopStatus = "sent" | "skipped" | "unavailable" | "disabled" | "failed";
type DisplayPolicy = { allowFocused: boolean; generic: boolean };
type Operation = DesktopNoticeKind | "install" | "remove";

export interface DesktopProcess {
	on(event: "close", listener: (code: number | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	stdout?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
	kill?(): unknown;
}

export interface DesktopNotifierOptions {
	wsl?: boolean;
	platform?: NodeJS.Platform;
	executable?: string;
	spawn?: (
		command: string,
		args: readonly string[],
		options: { stdio: ["ignore", "pipe", "ignore"]; windowsHide: boolean; timeout: number },
	) => DesktopProcess;
	timeoutMs?: number;
}

export interface DesktopNotifier {
	notify(kind: DesktopNoticeKind, options?: DisplayPolicy): Promise<DesktopStatus>;
	configure(operation: "install" | "remove"): Promise<boolean>;
	cancelPending(): void;
}

export function isWsl(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	release: string = osRelease(),
): boolean {
	return platform === "linux" && (Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(release));
}

function terminalFamily() {
	if (process.env.TMUX || process.env.SSH_CONNECTION) return "";
	const program = process.env.TERM_PROGRAM?.toLowerCase();
	if (program === "wezterm") return "wezterm-gui";
	return process.env.WT_SESSION && !program ? "windowsterminal" : "";
}

// Read only bundled assets, and only on an explicit desktop operation. Never
// interpolate activity text, shell input, user paths or environment values.
function encode(operation: Operation, policy?: DisplayPolicy) {
	const asset = (name: string) => readFileSync(new URL("./windows/" + name, import.meta.url));
	const configure = operation === "install" || operation === "remove";
	if (!configure && !Object.hasOwn(DESKTOP_MESSAGES, operation)) throw new Error("Unknown notice");
	const script = [
		`$operation = '${operation}'`,
		`$png = [Convert]::FromBase64String('${asset("pi.png").toString("base64")}')`,
		asset("identity.ps1").toString(),
		...(configure ? ["Set-PiIdentity"] : [
			`$message = '${policy?.generic ? "Pi update" : DESKTOP_MESSAGES[operation]}'`, `$terminal = '${terminalFamily()}'`,
			`$allowFocused = $${policy?.allowFocused ? "true" : "false"}`,
			asset("toast.ps1").toString(),
		]),
	].join("\n");
	return Buffer.from(script, "utf16le").toString("base64");
}

export function createDesktopNotifier(options: DesktopNotifierOptions = {}): DesktopNotifier {
	const platform = options.platform ?? process.platform;
	const wsl = options.wsl ?? isWsl(platform);
	const executable = options.executable ?? (platform === "win32"
		? String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
		: "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
	const spawn = options.spawn ?? ((command, args, settings) => nodeSpawn(command, args, settings));
	const active = new Map<DesktopProcess, () => void>();

	async function run(operation: Operation, policy?: DisplayPolicy): Promise<DesktopStatus> {
		if (!wsl && platform !== "win32") return "unavailable";
		// Each live banner may keep its own activation delegate until dismissed.
		if (active.size >= 4) return "skipped";
		try {
			const args = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encode(operation, policy)];
			const child = spawn(executable, args, {
				stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: options.timeoutMs ?? 40000,
			});
			return await new Promise<DesktopStatus>(resolve => {
				const finish = (status: DesktopStatus) => { active.delete(child); resolve(status); };
				active.set(child, () => finish("failed"));
				// Report Show() promptly. Keep the helper cancellable even after delivery.
				let output = "";
				child.stdout?.on("data", chunk => {
					output = (output + chunk.toString()).slice(-64);
					if (/^sent\r?\n/.test(output)) resolve("sent");
				});
				child.on("error", () => finish("failed"));
				child.on("close", code => finish(code === 0 ? "sent" : code === 10 ? "skipped" : code === 11 ? "disabled" : "failed"));
			});
		} catch { return "failed"; }
	}

	return {
		notify: run,
		configure: async operation => await run(operation) === "sent",
		cancelPending() {
			for (const [child, finish] of active) {
				try { child.kill?.(); } catch { /* Already gone. */ }
				finish();
			}
		},
	};
}
