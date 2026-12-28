import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export const MODES = ["working", "staged", "branch"] as const;
export type Mode = (typeof MODES)[number];

export const MAX_FILES = 500;
const SCAN_MAX_BYTES = 512 * 1024;
const PATCH_MAX_BYTES = 160 * 1024;
const PATCH_MAX_LINES = 4000;
const GIT_TIMEOUT_MS = 15_000;
const HEX = /^[0-9a-f]{40,64}$/;

export interface ChangedFile {
	/** Exact repository-relative path, used as argv for Git. Never interpolate. */
	path: string;
	status: string;
	kind: "added" | "modified" | "deleted" | "untracked";
	additions: number | null;
	deletions: number | null;
	binary: boolean;
	untracked: boolean;
}

export interface ModeChanges {
	mode: Mode;
	label: string;
	available: boolean;
	reason?: string;
	note?: string;
	files: ChangedFile[];
	/** All files parsed before the display cap. */
	total: number;
	omitted: number;
	/** False when Git output hit a byte limit before the list ended. */
	complete: boolean;
	truncated: boolean;
	additions: number;
	deletions: number;
	untracked: number;
	binary: number;
	commits?: number;
}

export type DiffSpec =
	| { kind: "diff"; cached: boolean; revisions: string[] }
	| { kind: "untracked" };

export interface GitRepo {
	root: string;
	env: NodeJS.ProcessEnv;
	head: string | null;
	branch: string | null;
	emptyTree?: string;
	/** Internal revision selection per mode. */
	specs: Record<Mode, DiffSpec>;
}

export interface ChangeSnapshotOk {
	ok: true;
	repo: GitRepo;
	modes: Record<Mode, ModeChanges>;
}

export interface ChangeSnapshotError {
	ok: false;
	kind: "not-repo" | "git-unavailable" | "error" | "cancelled";
	reason: string;
}

export type ChangeSnapshot = ChangeSnapshotOk | ChangeSnapshotError;

export interface PatchResult {
	ok: boolean;
	text: string;
	truncated: boolean;
	reason?: string;
}

export interface ScanOptions {
	signal?: AbortSignal;
}

interface RunResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	aborted: boolean;
	timedOut: boolean;
	error?: string;
}

function baseEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (
			key === "GIT_EXTERNAL_DIFF" || key === "GIT_DIR" || key === "GIT_WORK_TREE" ||
			key === "GIT_INDEX_FILE" || key === "GIT_COMMON_DIR" || key === "GIT_OBJECT_DIRECTORY" ||
			key === "GIT_ALTERNATE_OBJECT_DIRECTORIES" || key === "GIT_NAMESPACE" ||
			key === "GIT_PAGER" || key === "PAGER" || key === "GIT_DIFF_OPTS" ||
			key === "GIT_CONFIG_COUNT" || key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")
		) {
			delete env[key];
		}
	}
	env.GIT_PAGER = "cat";
	env.PAGER = "cat";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_OPTIONAL_LOCKS = "0";
	env.GIT_LITERAL_PATHSPECS = "1";
	return env;
}

function runGit(
	cwd: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	options: { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number } = {},
): Promise<RunResult> {
	const maxBytes = options.maxBytes ?? SCAN_MAX_BYTES;
	const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
	return new Promise(resolve => {
		if (options.signal?.aborted) {
			resolve({ code: null, signal: null, stdout: "", stderr: "", truncated: false, aborted: true, timedOut: false });
			return;
		}
		let settled = false;
		let truncated = false;
		let timedOut = false;
		let aborted = false;
		let error: string | undefined;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		const stderrLimit = 16 * 1024;

		let child: ReturnType<typeof spawn>;
		try {
			// Never use a shell: every path and revision is a separate argv element.
			child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
		} catch (caught) {
			resolve({
				code: null, signal: null, stdout: "", stderr: "", truncated: false, aborted: false, timedOut: false,
				error: caught instanceof Error ? caught.message : String(caught),
			});
			return;
		}

		const kill = () => {
			if (!child.killed) child.kill("SIGKILL");
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		timer.unref?.();

		const onAbort = () => {
			aborted = true;
			kill();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const finish = (code: number | null, termSignal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve({
				code, signal: termSignal,
				stdout: stdoutChunks.length ? Buffer.concat(stdoutChunks).toString("utf8") : "",
				stderr: stderrChunks.length ? Buffer.concat(stderrChunks).toString("utf8") : "",
				truncated, aborted, timedOut, error,
			});
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (truncated) return;
			const remaining = maxBytes - stdoutBytes;
			if (remaining <= 0) {
				truncated = true;
				kill();
				return;
			}
			if (chunk.length > remaining) {
				stdoutChunks.push(chunk.subarray(0, remaining));
				stdoutBytes = maxBytes;
				truncated = true;
				kill();
				return;
			}
			stdoutChunks.push(chunk);
			stdoutBytes += chunk.length;
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= stderrLimit) return;
			const remaining = stderrLimit - stderrBytes;
			const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrChunks.push(part);
			stderrBytes += part.length;
		});
		child.on("error", caught => {
			error = caught instanceof Error ? caught.message : String(caught);
			finish(null, null);
		});
		child.on("close", (code, termSignal) => finish(code, termSignal));
	});
}

function succeeded(result: RunResult): boolean {
	return !result.error && !result.aborted && !result.timedOut && (result.code === 0 || (result.truncated && result.code === null));
}

function safeReason(text: string): string {
	const line = stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
	if (!line) return "";
	return line.length > 240 ? line.slice(0, 239) + "…" : line;
}

function fail(kind: ChangeSnapshotError["kind"], reason: string): ChangeSnapshotError {
	return { ok: false, kind, reason };
}

type FilterResult = { ok: true; overrides: Array<[string, string]> } | { ok: false; reason: string };

/** Git config can name filter drivers; neutralise all configured ones so a diff never runs repo commands. */
async function filterOverrides(cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<FilterResult> {
	const result = await runGit(cwd, ["config", "-z", "--get-regexp", "^filter\\."], env, {
		signal, maxBytes: 128 * 1024, timeoutMs: 5_000,
	});
	if (result.aborted) return { ok: false, reason: "Cancelled." };
	if (result.error || result.timedOut) return { ok: false, reason: "Could not inspect Git configuration safely." };
	if (result.truncated) return { ok: false, reason: "Git filter configuration is too large to inspect safely." };
	if (result.code !== 0 && result.code !== 1) return { ok: false, reason: "Could not inspect Git configuration safely." };
	if (!result.stdout) return { ok: true, overrides: [] };
	const drivers = new Set<string>();
	for (const record of result.stdout.split("\0")) {
		const newline = record.indexOf("\n");
		if (newline < 0) continue;
		const key = record.slice(0, newline);
		const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(key);
		if (!match) continue;
		const driver = match[1];
		if (!driver || driver.length > 200) return { ok: false, reason: "A Git filter driver name is not supported safely." };
		drivers.add(driver);
		if (drivers.size > 128) return { ok: false, reason: "Too many Git filter drivers to inspect safely." };
	}
	const overrides: Array<[string, string]> = [];
	for (const driver of drivers) {
		overrides.push(
			[`filter.${driver}.clean`, "cat"],
			[`filter.${driver}.smudge`, "cat"],
			[`filter.${driver}.process`, ""],
			[`filter.${driver}.required`, "false"],
		);
	}
	return { ok: true, overrides };
}

function withConfig(env: NodeJS.ProcessEnv, overrides: Array<[string, string]>): NodeJS.ProcessEnv {
	const pairs: Array<[string, string]> = [
		["core.fsmonitor", "false"],
		["core.pager", "cat"],
		...overrides,
	];
	const next: NodeJS.ProcessEnv = { ...env };
	next.GIT_CONFIG_COUNT = String(pairs.length);
	for (const [index, [key, value]] of pairs.entries()) {
		next[`GIT_CONFIG_KEY_${index}`] = key;
		next[`GIT_CONFIG_VALUE_${index}`] = value;
	}
	return next;
}

interface OpenRepoOk {
	ok: true;
	repo: GitRepo;
}
type OpenRepoResult = OpenRepoOk | ChangeSnapshotError;

async function openRepo(cwd: string, signal?: AbortSignal): Promise<OpenRepoResult> {
	if (!cwd || !existsSync(cwd)) return fail("error", "The project working directory is not available.");
	try {
		if (!statSync(cwd).isDirectory()) return fail("error", "The project working directory is not a directory.");
	} catch {
		return fail("error", "The project working directory is not available.");
	}
	const env = baseEnv();
	const top = await runGit(cwd, ["rev-parse", "--show-toplevel"], env, { signal, maxBytes: 16 * 1024, timeoutMs: 5_000 });
	if (signal?.aborted || top.aborted) return fail("cancelled", "Cancelled.");
	if (top.error) {
		return fail("git-unavailable", "Git is not installed or could not be started.");
	}
	if (!succeeded(top)) {
		const detail = safeReason(top.stderr);
		if (/not a git repository/i.test(detail)) return fail("not-repo", "This directory is not a Git repository.");
		return fail("not-repo", detail || "This directory is not a Git repository.");
	}
	const root = top.stdout.replace(/\r?\n$/, "");
	if (!root) return fail("not-repo", "This directory is not a Git repository.");
	const inside = await runGit(root, ["rev-parse", "--is-inside-work-tree"], env, { signal, maxBytes: 1024, timeoutMs: 5_000 });
	if (signal?.aborted || inside.aborted) return fail("cancelled", "Cancelled.");
	if (!succeeded(inside) || inside.stdout.trim() !== "true") {
		return fail("not-repo", "This directory is not inside a Git working tree.");
	}

	const filters = await filterOverrides(root, env, signal);
	if (signal?.aborted) return fail("cancelled", "Cancelled.");
	if (!filters.ok) return fail("error", filters.reason);
	const safeEnv = withConfig(env, filters.overrides);

	const [headResult, branchResult] = await Promise.all([
		runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], safeEnv, { signal, maxBytes: 1024, timeoutMs: 5_000 }),
		runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], safeEnv, { signal, maxBytes: 4096, timeoutMs: 5_000 }),
	]);
	if (signal?.aborted) return fail("cancelled", "Cancelled.");
	const headText = headResult.stdout.trim();
	const head = succeeded(headResult) && HEX.test(headText) ? headText : null;
	const branch = succeeded(branchResult) ? branchResult.stdout.replace(/\r?\n$/, "") || null : null;

	let emptyTree: string | undefined;
	if (!head) {
		// hash-object without -w only computes the object id; it writes nothing.
		const empty = await runGit(root, ["hash-object", "-t", "tree", "/dev/null"], safeEnv, {
			signal, maxBytes: 1024, timeoutMs: 5_000,
		});
		if (signal?.aborted) return fail("cancelled", "Cancelled.");
		const value = empty.stdout.trim();
		if (succeeded(empty) && HEX.test(value)) emptyTree = value;
		if (!emptyTree) return fail("error", "Could not read the repository HEAD.");
	}

	const base = head ?? emptyTree!;
	const repo: GitRepo = {
		root, env: safeEnv, head, branch, emptyTree,
		specs: {
			working: { kind: "diff", cached: false, revisions: [base] },
			staged: { kind: "diff", cached: true, revisions: [base] },
			branch: { kind: "diff", cached: false, revisions: [] },
		},
	};
	return { ok: true, repo };
}

interface ParsedNumstat {
	files: Array<{ path: string; additions: number | null; deletions: number | null; binary: boolean }>;
	truncated: boolean;
}

function parseNumstat(stdout: string, truncated: boolean): ParsedNumstat {
	const records = stdout.split("\0");
	if (truncated) records.pop();
	const files: ParsedNumstat["files"] = [];
	for (const record of records) {
		if (!record) continue;
		const first = record.indexOf("\t");
		if (first < 0) continue;
		const second = record.indexOf("\t", first + 1);
		if (second < 0) continue;
		const addText = record.slice(0, first);
		const delText = record.slice(first + 1, second);
		const path = record.slice(second + 1);
		if (!path) continue;
		const binary = addText === "-" && delText === "-";
		const additions = binary ? null : Number(addText);
		const deletions = binary ? null : Number(delText);
		files.push({
			path,
			additions: additions !== null && Number.isFinite(additions) ? additions : null,
			deletions: deletions !== null && Number.isFinite(deletions) ? deletions : null,
			binary,
		});
	}
	return { files, truncated };
}

function parseNameStatus(stdout: string, truncated: boolean): { map: Map<string, string>; truncated: boolean } {
	const tokens = stdout.split("\0");
	if (truncated) tokens.pop();
	const map = new Map<string, string>();
	for (let index = 0; index + 1 < tokens.length; index += 2) {
		const status = tokens[index];
		const path = tokens[index + 1];
		if (!status || !path) continue;
		map.set(path, status);
	}
	return { map, truncated };
}

function kindFor(status: string): ChangedFile["kind"] {
	if (status === "?") return "untracked";
	if (status.startsWith("A")) return "added";
	if (status.startsWith("D")) return "deleted";
	return "modified";
}

function diffFlags(extra: string[]): string[] {
	return [
		"--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all",
		...extra,
	];
}

function specArgs(spec: DiffSpec): string[] {
	if (spec.kind !== "diff") return [];
	return [...(spec.cached ? ["--cached"] : []), ...spec.revisions];
}

interface DiffListOptions {
	label: string;
	includeUntracked: boolean;
	note?: string;
	commits?: number;
}

async function listDiff(repo: GitRepo, mode: Mode, spec: DiffSpec, options: DiffListOptions, signal?: AbortSignal): Promise<ModeChanges> {
	const run = (extra: string[], maxBytes = SCAN_MAX_BYTES) =>
		runGit(repo.root, ["--no-pager", "diff", ...diffFlags(extra), ...specArgs(spec), "--"], repo.env, {
			signal, maxBytes, timeoutMs: GIT_TIMEOUT_MS,
		});
	const [numResult, nameResult] = await Promise.all([run(["--numstat", "-z"]), run(["--name-status", "-z"])]);
	if (signal?.aborted || numResult.aborted) {
		return emptyMode(mode, options, false, "Cancelled.");
	}
	if (!succeeded(numResult)) {
		const reason = numResult.error ? "Git is not installed or could not be started."
			: numResult.timedOut ? "Git took too long to report changes."
			: safeReason(numResult.stderr) || "Git could not report changes.";
		return emptyMode(mode, options, false, reason);
	}
	const numeric = parseNumstat(numResult.stdout, numResult.truncated);
	const statuses = succeeded(nameResult) || nameResult.truncated
		? parseNameStatus(nameResult.stdout, nameResult.truncated)
		: { map: new Map<string, string>(), truncated: false };

	const files: ChangedFile[] = [];
	const seen = new Set<string>();
	for (const item of numeric.files) {
		const status = statuses.map.get(item.path) ?? "M";
		const normalizedStatus = status.slice(0, 2);
		seen.add(item.path);
		files.push({
			path: item.path,
			status: normalizedStatus,
			kind: kindFor(normalizedStatus),
			additions: item.additions,
			deletions: item.deletions,
			binary: item.binary,
			untracked: false,
		});
	}

	let complete = !numeric.truncated && !(nameResult.truncated && !succeeded(nameResult));
	let untrackedTruncated = false;
	if (options.includeUntracked) {
		const untrackedResult = await runGit(repo.root, ["ls-files", "--others", "--exclude-standard", "-z", "--"], repo.env, {
			signal, maxBytes: SCAN_MAX_BYTES, timeoutMs: GIT_TIMEOUT_MS,
		});
		if (signal?.aborted || untrackedResult.aborted) return emptyMode(mode, options, false, "Cancelled.");
		if (succeeded(untrackedResult) || untrackedResult.truncated) {
			const records = untrackedResult.stdout.split("\0");
			if (untrackedResult.truncated) records.pop();
			for (const path of records) {
				if (!path || seen.has(path) || !isSafeRepoPath(path)) continue;
				seen.add(path);
				files.push({
					path,
					status: "?",
					kind: "untracked",
					additions: null,
					deletions: null,
					binary: false,
					untracked: true,
				});
			}
			untrackedTruncated = untrackedResult.truncated;
			if (untrackedTruncated) complete = false;
		} else {
			// Failing to list untracked files does not hide the tracked diff.
			complete = false;
		}
	}

	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const total = files.length;
	const shown = files.slice(0, MAX_FILES);
	let additions = 0;
	let deletions = 0;
	let untracked = 0;
	let binary = 0;
	for (const file of files) {
		if (file.untracked) untracked++;
		else if (file.binary) binary++;
		else {
			additions += file.additions ?? 0;
			deletions += file.deletions ?? 0;
		}
	}
	return {
		mode,
		label: options.label,
		available: true,
		reason: undefined,
		note: options.note,
		files: shown,
		total,
		omitted: Math.max(0, total - shown.length),
		complete,
		truncated: !complete || total > shown.length,
		additions,
		deletions,
		untracked,
		binary,
		commits: options.commits,
	};
}

function emptyMode(mode: Mode, options: DiffListOptions, available: boolean, reason?: string): ModeChanges {
	return {
		mode,
		label: options.label,
		available,
		reason,
		note: options.note,
		files: [],
		total: 0,
		omitted: 0,
		complete: true,
		truncated: false,
		additions: 0,
		deletions: 0,
		untracked: 0,
		binary: 0,
		commits: options.commits,
	};
}

async function findBase(repo: GitRepo, signal?: AbortSignal): Promise<{ name: string; commit: string } | undefined> {
	const names: string[] = [];
	const originHead = await runGit(repo.root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo.env, {
		signal, maxBytes: 4096, timeoutMs: 5_000,
	});
	const originName = succeeded(originHead) ? originHead.stdout.replace(/\r?\n$/, "") : "";
	for (const name of [originName, "origin/main", "origin/master", "main", "master"]) {
		if (!name || name === repo.branch || names.includes(name)) continue;
		names.push(name);
	}
	for (const name of names) {
		if (signal?.aborted) return undefined;
		const result = await runGit(repo.root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], repo.env, {
			signal, maxBytes: 1024, timeoutMs: 5_000,
		});
		const commit = result.stdout.trim();
		if (succeeded(result) && HEX.test(commit)) return { name, commit };
	}
	return undefined;
}

async function scanBranch(repo: GitRepo, signal?: AbortSignal): Promise<ModeChanges> {
	const base = await findBase(repo, signal);
	if (!base) {
		return emptyMode("branch", { label: "Branch", includeUntracked: false }, false,
			"No base branch found. Tried origin/HEAD, origin/main, origin/master, main and master.");
	}
	const merge = await runGit(repo.root, ["merge-base", "HEAD", base.commit], repo.env, {
		signal, maxBytes: 1024, timeoutMs: 5_000,
	});
	if (signal?.aborted) return emptyMode("branch", { label: `Branch vs ${base.name}`, includeUntracked: false }, false, "Cancelled.");
	const mergeBase = merge.stdout.trim();
	if (!succeeded(merge) || !HEX.test(mergeBase)) {
		return emptyMode("branch", { label: `Branch vs ${base.name}`, includeUntracked: false }, false,
			`No common ancestor with ${base.name}.`);
	}
	const countResult = await runGit(repo.root, ["rev-list", "--count", `${mergeBase}..HEAD`], repo.env, {
		signal, maxBytes: 1024, timeoutMs: 5_000,
	});
	const commits = succeeded(countResult) ? Number.parseInt(countResult.stdout.trim(), 10) : undefined;
	const commitCount = commits !== undefined && Number.isFinite(commits) ? commits : undefined;
	repo.specs.branch = { kind: "diff", cached: false, revisions: [mergeBase, "HEAD"] };
	const note = commitCount === 0
		? `No commits ahead of ${base.name}.`
		: "Committed branch changes vs base; working tree changes are not included.";
	return listDiff(repo, "branch", repo.specs.branch, {
		label: `Branch vs ${base.name}`,
		includeUntracked: false,
		note,
		commits: commitCount,
	}, signal);
}

/** Read-only snapshot of working, staged and branch changes. Never mutates the repository. */
export async function scanChanges(cwd: string, options: ScanOptions = {}): Promise<ChangeSnapshot> {
	const opened = await openRepo(cwd, options.signal);
	if (!opened.ok) return opened;
	const repo = opened.repo;
	const workingLabel = repo.head ? "Working tree vs HEAD" : "Working tree vs empty repository";
	const stagedLabel = repo.head ? "Staged vs HEAD" : "Staged vs empty repository";
	const [working, staged, branch] = await Promise.all([
		listDiff(repo, "working", repo.specs.working, {
			label: workingLabel,
			includeUntracked: true,
			note: repo.head
				? "Staged, unstaged and untracked changes. Working tree changes are not attributed to the agent."
				: "No commits yet; compared with an empty tree. Working tree changes are not attributed to the agent.",
		}, options.signal),
		listDiff(repo, "staged", repo.specs.staged, {
			label: stagedLabel,
			includeUntracked: false,
			note: "Index changes only; working tree changes are not included.",
		}, options.signal),
		scanBranch(repo, options.signal),
	]);
	if (options.signal?.aborted) return fail("cancelled", "Cancelled.");
	return { ok: true, repo, modes: { working, staged, branch } };
}

/** Reject absolute paths and traversal, while allowing any valid Git filename inside the repository. */
export function isSafeRepoPath(path: string): boolean {
	if (!path || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return false;
	const segments = path.split("/");
	return segments.every(segment => segment !== "" && segment !== "." && segment !== "..");
}

export function normalizeRepoPath(input: string): string | undefined {
	let path = input;
	while (path.startsWith("./")) path = path.slice(2);
	return isSafeRepoPath(path) ? path : undefined;
}

function patchFlags(): string[] {
	return ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all"];
}

export interface LoadPatchOptions {
	signal?: AbortSignal;
	maxBytes?: number;
	maxLines?: number;
}

/** Load the bounded patch for one file already present in a scan result. */
export async function loadPatch(
	repo: GitRepo,
	mode: Mode,
	file: ChangedFile,
	options: LoadPatchOptions = {},
): Promise<PatchResult> {
	if (!isSafeRepoPath(file.path)) return { ok: false, text: "", truncated: false, reason: "Unsafe file path." };
	const maxBytes = Math.max(1024, options.maxBytes ?? PATCH_MAX_BYTES);
	const maxLines = Math.max(1, options.maxLines ?? PATCH_MAX_LINES);
	const spec = repo.specs[mode];
	let args: string[];
	if (file.untracked || spec.kind === "untracked") {
		args = ["--no-pager", "diff", ...patchFlags(), "--no-index", "--", "/dev/null", file.path];
	} else {
		args = ["--no-pager", "diff", ...patchFlags(), ...specArgs(spec), "--", file.path];
	}
	const result = await runGit(repo.root, args, repo.env, {
		signal: options.signal, maxBytes, timeoutMs: GIT_TIMEOUT_MS,
	});
	if (result.aborted) return { ok: false, text: "", truncated: false, reason: "Cancelled." };
	if (result.error) return { ok: false, text: "", truncated: false, reason: "Git is not installed or could not be started." };
	if (result.timedOut) return { ok: false, text: "", truncated: false, reason: "Git took too long to load this patch." };
	const untrackedDiff = file.untracked || spec.kind === "untracked";
	const codeOk = result.code === 0 || (untrackedDiff && result.code === 1) || (result.truncated && result.code === null);
	if (!codeOk) {
		return { ok: false, text: "", truncated: false, reason: safeReason(result.stderr) || "Git could not load this patch." };
	}
	let text = result.stdout;
	let truncated = result.truncated;
	const lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	if (lines.length > maxLines) {
		text = lines.slice(0, maxLines).join("\n");
		truncated = true;
	}
	return { ok: true, text, truncated };
}

export function modeCountLabel(mode: ModeChanges): string {
	const count = mode.complete ? String(mode.total) : `${mode.total}+`;
	return count;
}

export function formatCounts(mode: ModeChanges): string {
	const parts: string[] = [];
	if (mode.additions || mode.deletions) parts.push(`+${mode.additions} -${mode.deletions}`);
	if (mode.untracked) parts.push(`${mode.untracked} untracked`);
	if (mode.binary) parts.push(`${mode.binary} binary`);
	return parts.join(", ");
}

/** Strip terminal controls and ANSI while preserving diff whitespace and line structure. */
export function safeDiffText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
