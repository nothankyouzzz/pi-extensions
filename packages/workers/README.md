# @nothankyouzzz/pi-workers

A Node 24 library for Pi extensions that run local workers. It is not a Pi extension itself. The process pool uses only Node built-ins. The optional profile loader uses Pi’s Markdown parser. The host needs Pi 1.12’s `pi` executable on `PATH`.

Both hosts advertise their existing operations under Codemode discovery `api("workers")`. The callable names remain unchanged. Replies are bounded structured objects or arrays; a truncated reply carries a preview instead of malformed JSON. Private messages and public posts retain separate audiences and approval rules. Delivery uses Kit's scoped inbox, not a second model loop.

## Default model

Use `/prefs workers` to choose defaults for both hosts. Alternatively, create `workers.json` in Pi's **user agent directory** (usually `~/.pi/agent`). Example:

```json
{ "defaultModel": "provider/model-id", "defaultThinkingLevel": "high" }
```

`defaultWorkspace` optionally selects `inherit`, `branch` or `share` for new top-level workers without an explicit workspace. Nested workers continue to use their parent’s directory by default. The `Template` model choice removes the model pin; the `Automatic` effort choice removes the effort pin. Resetting the last preference removes the now-empty defaults file.

Use a model listed by `pi --list-models`. A full provider/model ID avoids ambiguity. Each top-level launch resolves the first applicable choice:

1. An explicit `model` argument (`inherit` selects the caller for this invocation).
2. The user's `workers.json` default, even for templates that name another model.
3. The user Markdown template's model, if present.
4. The current conversation's model.

The optional `defaultThinkingLevel` sets reasoning effort for new Subagent and Swarm workers, not the coordinator. Use `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Pi clamps unsupported levels to the model's capabilities; for example, DeepSeek Flash supports `off`, `low`, `high` and `max`. A thinking level pinned by the session's model scope takes precedence. Explicitly passing `model: "inherit"` in an invocation keeps the caller's model **and** effort. Nested workers inherit their immediate parent's selection.

Omit the field for the old behavior: the same model uses the caller's current effort; another model uses Pi's startup rules, including saved session settings when forking. Remove the file to restore template defaults. A malformed file or an unavailable or ambiguous choice stops the launch; no automatic fallback to another provider. This is a default, not a spending limit. Changes apply on the next launch, never to existing conversations. A different provider receives the delegated prompt and any history you explicitly fork.

## Worker speed

`WorkerOptions.speed` optionally requests `fast` or `ultrafast` for one process. Omit it or use `standard` for normal requests. This never inherits the coordinator's speed or a parent worker's environment. The same choice applies to follow-ups and restarts. It may cost more. Start a new worker to change an accelerated worker's model or speed.

The pool sets `PI_WORKER_SPEED` only for an explicit choice. During startup `bindWorkerScope` checks the child provider's `getSpeed` capability after session initialization. Before sending the first prompt, the pool requires a matching selected and available tier over IPC. If the child lacks the provider extension, the route is unsupported or the tier is unavailable, the launch fails rather than falling back. This checks provider support, not server delivery or quota. [Pi OpenAI](../openai#worker-speed) applies the tier only to foreground requests. Install it where worker processes can load it, not just as a coordinator `-e` argument.

## Saved session forks

[Subagent](../subagent#continue-a-saved-session) and [Swarm](../swarm#continue-a-saved-session) both accept `session` for a single top-level launch. Pi has no exclusive cross-process session writer lock. The shared helper **never opens the source for writing**: it validates the source in a streaming pass, then copies the tree bytes from the same read-only handle under a new Pi-generated header. Only this exclusive private copy goes to `--session`. The child verifies its ID and path before the first prompt. The worker gets a unique session in `worker-sessions/` under the Pi agent directory, outside the usual `pi -c` search. The source remains the rollback point. Follow-ups and crash recovery use the worker copy only. Stop the worker before opening that copy elsewhere. Copies persist until removed manually.

Use a standard Pi filename for ID lookup: exact ID or unique prefix in the current session directory, the agent's per-project `sessions/` directories or `worker-sessions/`. For other names use a `.jsonl` path (absolute, `~/…` or relative to the coordinator). The source must be a regular Pi v3 file up to 512 MiB (32 MiB per row, 500,000 entries) with a valid tree, existing working directory, assistant reply and recorded thinking level (or an explicit effort override). The coordinator retains branch settings, not message bodies. The separate Pi worker still loads the fork into memory; allow disk space for one copy. Publication uses a same-directory hard link and fails safely on unsupported filesystems. Wait for the source to settle: unsaved TUI state is not included. Changes during confirmation invalidate the launch.

The full tree is copied. Model context follows the last persisted branch and Pi's compaction rules. Saved model and effort are independent defaults. Both hosts accept an explicit `model` at launch, resolved as for ordinary workers. In this mode `inherit` selects only the coordinator's model, not its effort. Both hosts also accept an independent `thinking` override. The effective model must be in scope and support the effective effort, including any scope pin; never clamp or fall back silently. The TUI or RPC client confirms saved → effective values, project and worker tools for each copy. A different provider receives the active history; Pi's normal replay rules apply and encrypted reasoning or checkpoints may be incompatible. The host chooses the normal worker tools and instructions, not the source TUI's permissions. The working directory is shared, not isolated.

For extension hosts, bind `sessionForker(ctx, agentDir, activeTools)` from `@nothankyouzzz/pi-workers/extension` to one coordinator session. `activeTools` must return the current grants as a read-only set. Call the returned function with `{ kind, session, label, tools, model?, thinking?, speed?, sharedTasks? }` and a launch signal aborted on cancellation and teardown. Prefer a `WorkerLease` per member and a `LaunchPlan` per assignment. The lease owns cancellation, opening the workspace, final consent and identity checks, and startup rollback. `close()` joins the process and descendants before releasing the checkout. The accepted private session persists. Hosts still decide batch failure, messaging and delivery policy. `launchDefaults` reads a single preference snapshot and `workspaceBatch` pins one source revision and tracked patch per batch.

## Host

Create a `WorkerPool` per session. Choose a trusted extension entry point and explicit tool names. Validate every worker action and payload in `onRequest`, using the **first argument** for identity. The pool derives it from the sending process, not the payload.

```ts
import { fileURLToPath } from "node:url";
import { WorkerPool } from "@nothankyouzzz/pi-workers";

const pool = new WorkerPool({
  async onRequest(from, action, payload, signal) {
    signal.throwIfAborted();
    if (action !== "report" || typeof payload !== "string") throw new Error("Invalid report");
    return { receivedFrom: from, length: payload.length };
  },
});

try {
  await pool.start({
    id: "reader", kind: "subagent", cwd: process.cwd(),
    extension: fileURLToPath(import.meta.url),
    system: "Inspect the requested file without changing it.",
    tools: ["read", "report"],
  }, "Summarize README.md");
  const [reader] = await pool.wait(["reader"], { timeoutMs: 60_000 });
  // Check reader.state: timeout returns the current snapshot, not an error.
} finally {
  await pool.close();
}
```

In a long-lived extension, own the pool until `session_shutdown` and await `close()` there. Use absolute paths for `cwd`, `extension`, `sessionDir` and `fork`. Supply exact `provider/model` IDs, not fuzzy matches. `command` and `args` on the pool override the executable and prepend trusted arguments, e.g. to run an offline protocol fixture.

- `start` reserves the ID synchronously. `start` and `send` resolve on **acceptance**, not completion. An input handled without a run finishes immediately. Busy workers normally receive follow-ups. For an update to an active parent, use `send(id, message, "steer")` instead. A failed launch leaves a failed record; `kill` forgets it.
- `get` and `list` return snapshots. `onChange` receives status and activity; setting `onContent` opts into ID-only delta notifications instead of per-delta snapshots. In that mode `get` and `list` still expose live text for previews, but interleaved acknowledgements cannot publish unfinished text via `onChange`; `onSettled` reports one idle or failed result for accepted work, not individual low-level runs, retries, or kills. These snapshots contain the last 32,000 UTF-16 code units of assistant text and 16 short activity labels, excluding thinking, tool arguments, tool results and provider diagnostics. Treat assistant text as untrusted and potentially sensitive.
- `wait` watches the selected workers until all (or `mode: "any"`) are idle, stopped or failed. It returns **all** selected snapshots in order. Unknown IDs reject. Aborting its signal cancels only the wait.
- `setModel(id, "provider/model")` requires an idle worker. `send` reuses a live session or restarts a stopped/failed worker with the session file reported at startup. `fork` is used only on the first launch. Pi owns persistence; no prompt is automatically replayed after a crash.
- `kill(id)` stops the worker and releases the ID. `close()` terminates the whole pool permanently. Shutdown disconnects IPC, closes stdin and escalates to process signals if needed. Release any worktree **after** shutdown.

## Live preview

Pi extensions import `@nothankyouzzz/pi-workers/extension`, the TypeScript entry loaded by Pi itself so native renderers use the active theme, keybindings and module reloads. Use `isBusy(state)` and `workerTone(state)` for consistent activity counts and state colors in worker views. Ordinary Node clients can keep using compiled ESM. Only interactive hosts enable `capturePreview`.

`pool.transcript(id)` is a local, in-memory display projection separate from worker snapshots, tool responses, board posts and model input. It uses events already on the worker RPC stream, without polling, replaying tools, opening session files or importing fork history. The view uses Pi's own user, assistant, tool and editor components; it is not an attached terminal or a second agent loop.

The projection keeps up to 80 recent entries and about 192,000 UTF-16 code units per worker, with shorter per-item limits. It includes assignments, visible replies, selected built-in arguments such as paths and shell commands, text output and reported edit diffs. These can contain private information: take care when sharing a screen. It excludes hidden reasoning, provider diagnostics, arbitrary extension arguments, system prompts and image payloads. Normal child session persistence is independent of the preview.

## Coordinator delivery

`workerInbox(pi, customType)` from `@nothankyouzzz/pi-workers/inbox` delivers reports to an active host at the turn boundary, after tool results and before its next request. Call `send(ctx, text)` for a report, `settled(aborted)` at settlement, and `reset()` before replacing a session or branch. One busy-turn batch keeps an ordered prefix of at most 64 reports and 128 KiB, marks omitted reports, requests at most one continuation and never changes the user's steering or follow-up preferences. Idle reports can wake the host.

Use `selectedContext(source, ids)` from `/extension` to quote 1–8 visible user or assistant entries on the active branch as reference text (16,000 UTF-16 units total). This does not fork or share the whole session. `interactivePool` publishes a bounded stream of state transitions and footer counts without including responses or prompts.

## Worker

Use `bindWorkerScope(pi, kind)` from `@nothankyouzzz/pi-workers/binding` only in worker mode. Register child tools only if it returns a set of allowed names. The runtime binds `PI_TEAM_KIND`, `PI_TEAM_ID` and `PI_TEAM_TOOLS` at process creation. A worker tool can `await callHost("report", text, signal)` using its execution signal. Return JSON-serializable values from the host. Calls are concurrent and use a dedicated Node IPC channel, independent of Pi RPC stdin/stdout. Cancellation, host disconnect, or the 15-minute call deadline rejects the call. Host handlers must honor their signal; cancellation cannot undo side effects.

Pi command acknowledgements have a separate 45-second deadline. Worker execution has no implicit deadline. Use `wait` and `kill` for application-specific limits. The pool cancels interactive RPC dialogs rather than approving them. Prompts are prefixed to avoid slash-command dispatch. Additional system text travels via a private temporary file, removed after startup, not as literal command-line text.

**Not a sandbox.** Workers inherit the host account, environment and user-level Pi configuration. Project resources subject to trust are disabled with `--no-approve`; built-in MCP is off unless `mcp: true`. An empty tool list selects `--no-tools`. Check project trust and allowed models, tools and MCP exposure in the host before delegating. Keep the extension path, environment overrides and executable under host control. Sessions can persist prompts and results.

Wrap pool options with `trackActivity(options, publish)` from the same binding module to observe just transitions in the number of busy workers. A single stream can produce thousands of deltas without causing a single extra counter update.

## Workspaces

`openWorkspace(cwd, mode, id)` from `@nothankyouzzz/pi-workers/workspace` returns `{ cwd, branch?, release }`. `inherit` keeps the supplied directory, `share` creates an isolated worktree with tracked local changes, and `branch` starts a clean branch at HEAD. The caller owns the workspace. Await `release()` and surface its warning if changes or unmerged work require manual attention.

Worktrees live below `PI_WORKTREE_ROOT` when configured, otherwise under `$XDG_STATE_HOME/pi-workers` (default `~/.local/state/pi-workers`). Clean, unchanged checkouts are removed on release. Commits, unstaged or staged changes, untracked or ignored files, or a changed branch cause retention. Use `git worktree list` to locate them. Review work before manually removing a retained worktree.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
