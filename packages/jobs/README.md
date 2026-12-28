# @nothankyouzzz/pi-jobs

Run explicit local background jobs in Pi, read their output, and stop them without leaving child processes behind. Nothing starts on its own: every start — human `/jobs start` or agent `monitor_start` — requires a trusted project, a live Pi TUI and confirmation of the exact command and working directory. A worker or non-interactive session cannot start or stop a job.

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

The agent tools are:

- `monitor_start` — start a shell command in the current session working directory. Requires a trusted project and a live Pi TUI. Every call shows the exact command and `ctx.cwd` in a confirmation dialog before spawning. There is no `cwd` argument. `/jobs start` uses the same policy and dialog for the human.
- `monitor_list` — list jobs with status, duration, exit information and sanitized command text.
- `monitor_read` — read bounded recent output and status for one job. Optional `wait_ms` (0–30000) waits for the job to finish or the timeout, and optional `max_lines` (1–500, default 120) limits the returned tail. A timeout or cancellation never stops the job.
- `monitor_stop` — stop a running job after the same user confirmation in the TUI. It sends SIGTERM to the job's process group, then SIGKILL if it does not exit.

Commands are accepted exactly as typed and passed to the shell unchanged. Control characters (except a normal newline), C1 controls, bidi overrides and Unicode line separators are rejected before confirmation instead of being silently rewritten; a working directory containing any control character is rejected too. Plain multi-line commands are allowed and shown line for line. Commands are capped at 4,096 characters. Never put secrets in commands, and treat job output as session data.

Jobs do not wake the model by default. Completion appears on Pi's in-app activity bus (`source: "jobs"`), with states `running`, `done`, `failed` and `removed`; activity events carry only the job id, a generic label and a short non-sensitive detail such as an exit code or duration — never raw commands, directories or output. `/jobs` panels and `monitor_read` show the command and output locally. The optional statusline component `jobs` publishes `jobs N` only on TUI running-count transitions, clears when the count reaches zero, on session reset and on TUI shutdown, and is never published for RPC, print or JSON sessions.

## One-shot watches

```text
/jobs watch j1                    # normal exit, failure or timeout
/jobs watch j2 failure            # nonzero exit, signal or timeout
/jobs watch j3 match Server ready # case-sensitive literal, not a regular expression
/jobs watch                       # list active watches
/jobs unwatch j1                  # leave the process running
```

Use one rule per running job. Matching includes the retained log and new sanitized output (including partial lines); overlong lines are truncated at the log limit. The first match consumes the watch. Stopping a job, leaving the branch or reloading cancels it. Job completion also removes unmatched rules.

Only a user command such as `/jobs watch --wake j2 failure` can request a model wake. It requires a separate confirmation in a trusted, interactive session. It can start one **billable agent run**, not necessarily one provider request. A busy agent, pending input, loss of trust or a non-empty editor falls back to a local notice without a deferred wake. The notice carries only a job ID and event type; the normal conversation is still sent to the provider. No watch is armed by a tool call. For a check tied to a specific checkout, use [Goal](../goal#workspace-checks).

## Limits and lifecycle

- The job registry and watches are in memory only. Tool messages, an explicitly authorized wake and command side effects follow normal Pi and OS persistence rules.
- At most 8 jobs run at once and 20 are tracked. Starting another job evicts the oldest finished job and publishes `removed`.
- Each job stores at most 48 KiB, 800 lines and 2,000 characters per line. Older output is dropped before storage; incoming pipes are still drained so a noisy child cannot block on a full pipe. Output is stripped of ANSI/OSC sequences, C0/C1 controls, bidi overrides and line separators before it is stored or shown.
- Each job has a 30-minute runtime limit. On timeout it receives SIGTERM, then SIGKILL after 1.5 seconds, and its final status is `timed_out`.
- On Linux/POSIX each job starts in its own process group (`detached: true`). Stopping signals the whole group, and normal shell exit also reaps background children left in that group. On Windows, cleanup uses the child handle as a best-effort fallback.
- `session_tree`, `session_start`, `session_shutdown` (quit, reload, new, resume, fork) kill running groups with SIGKILL immediately, clear all jobs, and publish one `removed` per job synchronously. Running jobs are detached before the kill, so late output, close events and force timers cannot emit settled events or touch the new branch. A confirmation that is still open across a reset is cancelled by a manager generation token and cannot spawn. Cancelling a confirmation or a `monitor_read` wait does not leave a process behind; `monitor_read` cancellation leaves the job running.
- stdin is closed and stdout/stderr are merged. Interactive programs, full-screen TUIs, password prompts and commands that expect a terminal are not supported.
- A hard Pi crash or `SIGKILL` of the Pi process itself cannot run the shutdown cleanup; use `/jobs stop` or let a job's runtime limit end it when the session is alive.

## Tests

From the repository root:

```sh
pnpm --filter ./packages/jobs check
pnpm --filter ./packages/jobs test
```

Tests run small local commands only (`printf`, `sleep`, a tiny Node script) and cover output bounds and sanitization, exit codes, process-group cleanup, SIGTERM escalation, runtime timeouts, session cleanup and late-event suppression, generation guards for pending confirmations, `/jobs start`, control/bidi command rejection, statusline TUI-only transitions, activity metadata and panel layout at narrow widths. The POSIX process-group test is skipped on Windows.

## Scheduled checks

`/loop every 30s 3 pnpm test` asks to approve the exact command, directory and **whole batch**. It starts immediately, then waits 30 seconds after each success. No overlap, retries or catch-up. `/loop status` and `/activity` show progress and the next start. `/loop cancel` prevents future starts; an in-flight job still needs `/jobs stop <id>`.

Only the interactive TUI in a trusted directory can approve a schedule. One batch per session, 1–20 runs, minimum 5 seconds between runs, no starts at or after one hour. All planned starts must fit that hour even ignoring command duration. Jobs retain their 30-minute timeout. A failure, stop, lost trust, new blocking permission, tree change, reload or shutdown ends the batch. When installed, [Permissions](../permissions) checks `monitor_start` before approval and each start; an ask or deny rule prevents automatic launches.

This schedules **shell commands, not model prompts**. Pi does not spend model tokens to poll or run a loop. The approved command can spend money or have external effects. Never use a timer as authorization to deploy, publish or push. [Tests](test/loop.test.ts) cover actual process completion, expiry constraints, cancellation and rule changes.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
