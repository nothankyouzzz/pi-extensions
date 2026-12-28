# @nothankyouzzz/pi-activity

See what needs attention in the current Pi session. One small, session-local center shows live work from tasks, jobs, subagents, swarm, goals and plans, plus Pi's own working state and UI prompts.

## Install

From the [workspace root](../../README.md), run `pi install ./packages/activity`, then `/reload`. Tested with Pi 1.12.0 and Node 24. The extension does nothing in Pi workers (`PI_AGENT_ROLE=worker`, subagents or swarm members).

## Use

```text
/activity
/activity tasks
```

`/activity [source]` opens a live overlay. The optional source filter is completed with Tab and can be changed inside the view with **f**. Entries update without reopening the panel.

| Key | Action |
| --- | --- |
| ↑ / ↓, `j` / `k`, Page Up / Page Down | Scroll the list |
| Home / End | Jump to the newest or oldest entry |
| Enter | Inspect the selected job log, task, worker, goal or local recap when its extension is available. |
| `f` | Cycle between all sources and each observed source |
| Esc, `q`, Ctrl+C | Close the overlay |

Mouse wheel scrolling works in fullscreen mode. Newest updated entries appear first. While the view is following the newest row, updates stay visible; after scrolling away, the selected activity stays put while new events arrive. Narrow terminals use a compact single-line layout, and CJK and wide glyphs are measured in terminal columns.

## What it shows

- The activity bus from [pi-contracts](../contracts): `tasks`, `jobs`, `subagents`, `swarm`, `goal` and `plan` publishers send display metadata with `state` `pending`, `running`, `waiting`, `done`, `failed` or `removed`.
- Main Pi agent state from `agent_start` and `agent_settled` (`agent/main`: working then idle). `agent_end` is not final because Pi may still retry or continue automatically.
- Standard confirmation, selection, input and editor dialogs during an agent run (`ui/prompt`, detail is the prompt kind only). Opening a custom panel such as `/subagents` or `/swarm` does not mean the agent is waiting. Blocking custom screens such as `ask_question` and plan review explicitly publish their own waiting state. Prompt titles and transcript content are not copied.

The list is deduplicated by `(source, id)`. A changed entry moves to the newest position; an exact repeat is ignored. A `removed` event deletes the entry. The store keeps at most 200 entries in memory and is cleared on `/tree`, `session_shutdown` and a new session. Events published during initial `session_start` by other extensions are preserved, not cleared by this extension's startup handler. Nothing is written to disk or restored across reloads.

## Agent tool

`activity_list` returns bounded metadata from the same store:

```json
{
  "total": 12,
  "entries": [
    { "source": "jobs", "id": "build", "label": "Build", "state": "failed", "detail": "exit 1" }
  ],
  "truncated": false
}
```

Pass optional `source` to filter and `limit` (1–50, default 20) to cap entries. Entries are newest first and include only `source`, `id`, `label`, `state` and optional `detail`; the response is bounded well below 50 KiB. Labels and details are data, not instructions.

## Notifications and privacy

When an activity **changes into** `failed` or `waiting`, a short in-app `ctx.ui.notify` is shown. Transitions are coalesced for 350 ms into one message; a pending item that resolves or disappears before then is dropped. The message contains source, label and state, never `detail`, raw prompt text, UI titles, tool arguments or commands. It does not open a dialog, move focus, edit the draft, write status or trigger a model turn. Notifications are local to the active Pi UI and are skipped when no UI is available.

No terminal bell or OS notification sound is produced by default. Pass `--activity-sound` to explicitly opt in to a terminal bell alongside an in-app notification (respected when the session starts).

With [pi-settings](../settings), open `/prefs notifications` to set the bell, waiting/job-failure notices, completion alerts for long runs, focus filtering and desktop detail. Generic uses just “Pi update”; Event only uses fixed event text. Neither includes prompts or command output. These filters use `notifications.json`; Windows registration and opt-in stay in `activity.json`.

### Windows / WSL desktop notifications

Desktop alerts are off by default. In the interactive Pi TUI:

| Command | Behavior |
| --- | --- |
| `/activity desktop` | Show the current state and available controls. |
| `/activity desktop on` | Register **Pi** and its icon for the current Windows user and enable alerts in this Pi profile. |
| `/activity desktop test` | Request one test banner, even while focused. Requires alerts to be on. |
| `/activity desktop off` | Stop alerts and release live click handlers. Keep the Windows identity. |
| `/activity desktop remove` | After confirmation, turn off alerts and remove the owned identity and icon, not the terminal or other applications. |

The on/off preference lives in `activity.json` in the Pi agent directory. For one launch, `pi --activity-desktop` overrides the saved preference without changing it. The first alert also installs the identity if needed. Other enabled profiles or a future opt-in can register it again.

While the terminal is unfocused, a request for input, a failure, or a successful activity lasting at least 30 seconds can show one banner. The messages are fixed: **Waiting for your input**, **Task failed**, or **Task completed**. No prompts, commands, labels, tool output or working directories are handed to Windows. Repeated state changes and notices already delivered by Jobs are suppressed.

Windows PowerShell is only the transport. Pi uses the current user's `HKCU\Software\Classes\AppUserModelId\Pi.Activity` and `%LOCALAPPDATA%\Pi.Activity\pi.png` ([Pi website icon and license](src/windows/ICON-LICENSE.md)). No administrator rights, protocol handler, scheduled task or startup service are needed. The executable is the built-in Windows PowerShell under `C:\Windows\System32` (on WSL, `/mnt/c/Windows/System32`). A terminal bell is the fallback when the transport is unavailable; Windows can still silence accepted alerts.

**Click to return:** when exactly one matching WezTerm or Windows Terminal window is visible, the live banner can bring that window forward. The transient helper rechecks its handle, owning process and window class on click. It exits on click, dismissal or after 30 seconds. It never opens a new terminal, activates a different tab, runs a link or guesses among several windows. Notification Center history does not have a persistent click handler.

`createFocusTracker` (from `src/focus.ts`, also re-exported from `src/index.ts`) is a small reusable listener for local extensions: it consumes only DEC 1004 focus reports and restores the terminal mode on dispose.

## Limits

- Display metadata only: publishers are responsible for keeping labels and details free of prompts, payloads, logs and credentials.
- The activity list is not a history. Completed and failed entries remain until removed, evicted by the 200-entry bound, or the session/tree/shutdown clears them.
- The overlay is available only in interactive TUI mode. In RPC mode with UI, `/activity` reports that it requires interactive Pi.
- Foreground detection combines terminal focus reports and a conservative Windows window check. Another terminal or editor in front may suppress an alert. Multiplexers, SSH, ambiguous windows and Windows foreground restrictions can prevent click-to-return. The 30-second activity threshold resets on tree, session change and shutdown.

### Manual desktop check

Enable alerts, run `/activity desktop test` and check for the Pi name and icon. For the automatic path, in a trusted throwaway project approve `/jobs start node -e "setTimeout(()=>{},31000)"`. Focus a non-terminal window. Expect one **Task completed** banner with no command text. Click while visible to test returning to the terminal. Repeat with the terminal in front (no automatic toast). The [automated tests](test/desktop.test.ts) stub the transport; they never send real alerts.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
