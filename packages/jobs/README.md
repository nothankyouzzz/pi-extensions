# @nothankyouzzz/pi-jobs

Run local background jobs in Pi, read bounded output and stop process groups. Starting or stopping requires a trusted project in an interactive Pi TUI. Workers and non-interactive sessions cannot start or stop jobs. **Agent tool calls use Pi's normal permission checks. Jobs does not add a second prompt.**

## Install

From the [workspace root](../../README.md), run `pi install ./packages/jobs`, then `/reload`. Targets Pi 1.12 and Node.js 24.

## Use

| Command | Action |
| --- | --- |
| `/jobs` or `/jobs list` | List tracked jobs and open the live list panel in the TUI |
| `/jobs start <command>` | Start a job yourself after a confirmation dialog showing its exact command and directory. Requires a trusted project and the interactive TUI; the command is never altered |
| `/jobs <id>` | Open that job's live log view |
| `/jobs stop <id>` | Stop a running job after a confirmation dialog showing its exact command and directory |

In the panel, **↑ / ↓** or **j / k** selects a job, **Enter** opens its log, and **Esc** goes back or closes. The log view follows new output; scroll with **↑ / ↓**, **j / k**, **Page Up / Down** and **Home / End**, and **End** re-enables following. Press **s** or **x** to stop the selected running job, then **y** to confirm or **n** / **Esc** to cancel. **q** closes the panel. Pi's selection keybindings and the mouse wheel work too. In RPC/print/JSON mode `/jobs` only prints or notifies the list; starting and stopping stay in the TUI.

## Agent tools

- `job_start({ command, timeout? })` runs in the session directory and returns a job ID immediately. The optional timeout is in seconds (1–1800, default 1800).
- `job_status({})` lists tracked commands, statuses, durations and exits. Supply `id` for one job's output, or `lines` for bounded tails (1–500; default 120 for one job, 20 per job for a group).
- `job_status({ id, wait: true })` waits for that process. Omit `id` to wait for the current set of running jobs and retrieve any as-yet undelivered results. It does not poll the model. Cancelling a wait leaves the processes running.
- `job_stop({ id })` stops a running job. It signals the process group with SIGTERM and escalates to SIGKILL if needed.

Codemode receives objects, not terminal sentences: use `const { id } = await tools.job_start({command})`, then `const { status, exitCode, output, artifact } = await tools.job_status({id, wait: true})` if blocked on the result. List and group reads return `{ jobs }`. With [Artifacts](../artifacts), large logs can be searched and paged separately.

**Completion is automatic for agent-started jobs.** Pi batches results at the next turn boundary, after normal tool results. The agent can continue an active run to handle them. When idle, results wait for the next prompt; there is no automatic wake. Reading a finished job's output directly or waiting for it consumes its pending notification. A list-only query does not. Receipts belong to the branch, not the live job list. A finished job evicted from the 20-entry registry can still deliver its exit and a bounded tail, or be consumed by ID or wait-all before delivery. The inbox holds up to 64 receipts and renders at most 128 KiB per delivery; overflow is reported explicitly. There is no need to arm a watch.

Results can enter the conversation and be sent to the model. They contain status, a short command preview and a bounded tail (up to 5 lines on success or 20 otherwise). When `job_status` is disabled or requires approval, only status metadata is returned automatically. Jobs started by users, loops and Goal do not automatically send output to the model.

Commands are accepted exactly as typed and passed to the shell unchanged. Control characters (except a normal newline), C1 controls, bidi overrides and Unicode line separators are rejected before launch instead of being silently rewritten; a working directory containing any control character is rejected too. Plain multi-line commands are allowed. Commands are capped at 4,096 characters. Never put secrets in commands, and treat job output as session data.

## Agent permissions

[Permissions](../permissions) checks tool calls before execution. With no matching rule (or without Permissions), a trusted interactive session can run background commands without a Jobs prompt. An `ask` rule asks once per call; a refusal or `deny` blocks the operation. Other Pi and extension checks still apply. Jobs keeps no grants. Existing repeat approvals disappear on reload.

Existing Permissions rules for the retired `monitor_*` names still apply to their replacements. Use `shell.execute` to cover foreground and background shell tools together. To ask for background starts and stops in this session:

```text
/permissions add ask job_start
/permissions add ask job_stop
```

A rule for `bash` alone does not restrict `job_start`. Configure both to restrict both execution paths. These tools run with your account's permissions, not in a sandbox. User commands such as `/jobs start`, `/jobs stop`, `/goal check`, scheduled batches and paid wake requests have their own confirmation because they do not pass through the agent's tool-call hook.

Jobs do not wake the model by default. Completion appears on Pi's in-app activity bus (`source: "jobs"`), with states `running`, `done`, `failed` and `removed`; activity events carry only the job id, a generic label and a short non-sensitive detail such as an exit code or duration — never raw commands, directories or output. `/jobs` panels and `job_status` show the command and output locally. The optional statusline component `jobs` publishes `jobs N` only on TUI running-count transitions, clears when the count reaches zero, on session reset and on TUI shutdown, and is never published for RPC, print or JSON sessions.

## One-shot watches

```text
/jobs watch j1                    # normal exit, failure or timeout
/jobs watch j2 failure            # nonzero exit, signal or timeout
/jobs watch j3 match Server ready # case-sensitive literal, not a regular expression
/jobs watch                       # list active watches
/jobs unwatch j1                  # leave the process running
```

Use one rule per running job. Matching includes the retained log and new sanitized output (including partial lines); overlong lines are truncated at the log limit. The first match consumes the watch. Stopping a job, leaving the branch or reloading cancels it. Job completion also removes unmatched rules.

With [Activity desktop alerts](../activity#windows--wsl-desktop-notifications) enabled, a watch hit also requests one focus-filtered banner. Only the outcome is shared, never the ID, command, match phrase or output. A match can alert before exit; it does not alert again at exit. Ordinary jobs do not send desktop alerts. A desktop banner cannot wake the model.

Only a user command such as `/jobs watch --wake j2 failure` can request a model wake. It requires a separate confirmation in a trusted, interactive session. It can start one **billable agent run**, not necessarily one provider request. A busy agent, pending input, loss of trust or a non-empty editor falls back to a local notice without a deferred wake. The notice carries only a job ID and event type; the normal conversation is still sent to the provider. No watch is armed by a tool call. For a check tied to a specific checkout, use [Goal](../goal#workspace-checks).

## Limits and lifecycle

- The job registry and watches are in memory only. Tool messages, an explicitly authorized wake and command side effects follow normal Pi and OS persistence rules.
- At most 8 jobs run at once and 20 are tracked. Starting another job evicts the oldest finished job and publishes `removed`.
- Each job stores at most 48 KiB, 800 lines and 2,000 characters per line. Older output is dropped before storage; incoming pipes are still drained so a noisy child cannot block on a full pipe. Output is stripped of ANSI/OSC sequences, C0/C1 controls, bidi overrides and line separators before it is stored or shown.
- Each job has at most a 30-minute runtime limit. On timeout it receives SIGTERM, then SIGKILL after 1.5 seconds, and its final status is `timed_out`.
- On Linux/POSIX each job starts in its own process group (`detached: true`). Stopping signals the whole group, and normal shell exit also reaps background children left in that group. On Windows, cleanup uses the child handle as a best-effort fallback.
- Real branch switches, session replacement and shutdown (quit, reload, new, resume, fork) discard pending receipts, kill running groups with SIGKILL immediately, clear all jobs, and publish one `removed` per job synchronously. Running jobs are detached before the kill, so late output, close events and force timers cannot emit settled events or touch the new branch. A confirmation that is still open across a reset is cancelled by a manager generation token and cannot spawn. Cancelling a confirmation or a `job_status` wait does not leave a process behind; `job_status` cancellation leaves the job running.
- stdin is closed and stdout/stderr are merged. Interactive programs, full-screen TUIs, password prompts and commands that expect a terminal are not supported.
- A hard Pi crash or `SIGKILL` of the Pi process itself cannot run the shutdown cleanup; use `/jobs stop` or let a job's runtime limit end it when the session is alive.

## Tests

From the repository root:

```sh
pnpm --filter ./packages/jobs check
pnpm --filter ./packages/jobs test
```

Tests run small local commands only (`printf`, `sleep`, a tiny Node script) and cover output bounds and sanitization, exit codes, process-group cleanup, SIGTERM escalation, runtime timeouts, session cleanup and late-event suppression, generation guards for pending confirmations, `/jobs start`, control/bidi command rejection, statusline TUI-only transitions, activity metadata and panel layout at narrow widths. Integration tests exercise the Permissions hook before real starts and stops, including denied calls and a branch change during confirmation. The POSIX process-group test is skipped on Windows.

## Scheduled checks

`/loop every 30s 3 pnpm test` asks to approve the exact command, directory and **whole batch**. It starts immediately, then waits 30 seconds after each success. No overlap, retries or catch-up. `/loop status` and `/activity` show progress and the next start. `/loop cancel` prevents future starts; an in-flight job still needs `/jobs stop <id>`.

Only the interactive TUI in a trusted directory can approve a schedule. One batch per session, 1–20 runs, minimum 5 seconds between runs, no starts at or after one hour. All planned starts must fit that hour even ignoring command duration. Jobs retain their 30-minute timeout. A failure, stop, lost trust, new blocking permission, tree change, reload or shutdown ends the batch. Session command approvals for `job_start` do not apply: `/loop` still asks for its own explicit batch approval. When installed, [Permissions](../permissions) checks `job_start` before approval and each start; an ask or deny rule prevents automatic launches.

This schedules **shell commands, not model prompts**. Pi does not spend model tokens to poll or run a loop. The approved command can spend money or have external effects. Never use a timer as authorization to deploy, publish or push. [Tests](test/loop.test.ts) cover actual process completion, expiry constraints, cancellation and rule changes.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
