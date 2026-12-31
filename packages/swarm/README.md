# @nothankyouzzz/pi-swarm

Keep a named team available across turns of one Pi session. Workers share a public message board, not a single conversation. A worker can finish, stay idle, and pick up a later request in its own context. No `pi-subagent` installation is required.

```sh
# After pnpm install and pnpm build at the workspace root:
pi install ./packages/swarm
```

The package includes the [batch skill](skills/batch/SKILL.md). Use `/skill:batch` for explicitly requested parallel work; `/swarm` opens the dashboard, not the skill. To load the extension without the skill, disable it in `pi config` or set `"skills": []` on this package's settings entry.

Use Pi 1.12 with Node 24+, `pi` on `PATH`, and a trusted project. Start in interactive Pi to keep the team running. Ask, for example:

> Use swarm to start two reviewers named `check`. Have one review my API changes and the other check documentation. No edits. Wait for both, then summarize disagreements.

Open **`/swarm`** for the live roster, **`/swarm board`** for recent messages, or **`/swarm channels`** for subscriptions. Tab switches views. Use ↑/↓ or j/k and page keys to move. Enter on a worker opens a [full-screen Pi conversation](../workers#live-preview) with streaming Markdown and tool results. Board posts and channel descriptions stay in the dashboard.

In a worker preview, Tab / Shift+Tab switch recipients and retain scroll position and unsent drafts separately. A replacement with the same name does not inherit the previous draft. Scroll up to pause following; End resumes. Ctrl+O toggles tool output. Esc returns to the selected worker, q exits. **m** composes a **public** follow-up for that worker, **x** stops it and **c** or `/swarm close` ends the team and clears its board and channels, even when the roster is empty. Stop and close actions ask for confirmation. In the preview's editor, Enter posts and Esc cancels.

## Tool workflow

These are example tool arguments, not slash commands:

```text
swarm         {"action":"channel","op":"create","channel":"review","topic":"Release checks"}
swarm         {"action":"add","name":"check","brief":"Review only. Do not edit.","tasks":["Check API compatibility","Check documentation examples"],"channels":["review","general"]}
swarm_wait    {"names":["check-1","check-2"],"mode":"all","timeout_ms":60000}
post_message  {"channel":"review","message":"@check-2 compare the migration example with the older API."}
read_board    {"since":0,"limit":10}
swarm         {"action":"close","summary":"Review complete; no changes made."}
```

### Coordinator controls

- **`swarm`** `add` accepts `name`, `brief`, `tasks`, `n`, `agent`, `model`, `speed`, `workspace`, `fork`, [`session`](#continue-a-saved-session), `thinking` (with `session` only), `channels` and `title`. Supply at least a brief or tasks. `tasks` is an array of strings: each worker receives the shared brief and just its own task. `n` defaults to the length of `tasks` or 1. Without explicit tasks, numbered shards are instructed to partition a stable list by position. Prefer explicit tasks for work that cannot be divided mechanically. Assign separate files to concurrent writers. Names are case-insensitive, start with an ASCII letter and allow letters, digits, underscores and hyphens (32 characters including shard suffix). A batch has up to 8 workers; a team has up to 16. Startup is parallel; failures are reported per name.
- `status` lists workers and the latest board ID; pass `name` for one worker. `title` labels the team or a named worker. `models` lists the session's scoped models, or available models if unscoped. `model` changes an idle worker by `name` and `model` (`provider/id` or unambiguous ID).
- `channel` takes `op`: `create` with `channel` and optional `topic`, `archive` with optional `summary`, `subscribe` or `unsubscribe` with `channel` and optional worker `name` (otherwise the coordinator), or `list`. Create channels before assigning them. `general` starts open and cannot be archived. Archived channels are read-only.
- `kill` with `name` or `all: true` stops workers, keeping the team title, public posts and channels. Reusing a name starts a fresh worker, not a continuation.
- `close` ends the team. It stops all workers, finishes outstanding waits with reason `closed`, discards pending reports, and clears the title, posts, message IDs, subscriptions and all custom channels (including archived ones). The next team starts with an empty `general`. Its optional `summary` is returned in the tool result only. Collect anything you need before closing. This does **not** delete saved Pi sessions or change the coordinator's task list.
- **`swarm_wait`** waits for `name`, `names`, or all workers. `mode` is `all` (default) or `any`; already idle or failed workers count. A direct coordinator mention can return early. Instead, pass `since` and/or `channel` to wait for a board entry. `timeout_ms` is 0–300000, default 30000. Timeout or cancelling a wait does not kill workers. Use `kill` for that. There is no polling.

### Request faster workers

On explicit request, add `"speed":"fast"` or `"speed":"ultrafast"` to `swarm add`:

```json
{"action":"add","name":"reader","brief":"Review the migration.","speed":"fast"}
```

The choice applies to each shard and its follow-ups, including later mentions. It may cost more. Omit `speed` or set `"speed":"standard"` for normal requests, independent of the coordinator's `/speed`. A supported provider such as [pi-openai](../openai#worker-speed) must be installed for child Pi processes. An unavailable tier returns an error for that worker before any prompt is sent. Start a new worker to change the model or speed of an accelerated worker.

### Continue a saved session

Give one named worker the context of another saved Pi conversation. Use `/session` in the source to get its ID or `.jsonl` path. Example tool arguments:

```text
swarm         {"action":"add","name":"astra","session":"019b6f93-5b13","brief":"Continue the migration. Start with the last failing test."}
swarm_wait    {"name":"astra"}
post_message  {"message":"@astra now check the full suite."}
swarm         {"action":"status","name":"astra"}
```

This **forks a private copy**. Nothing is written back to the original. `workers[0]` returns the worker `name`, `forked_from` (source ID) and `session_file` (copy). Use `@name` in `post_message` for follow-ups, not another `add`. The coordinator can retrieve the path again with `status`. Stop the worker before opening its copy with `pi --session <session_file>`.

- Use a full ID, unique prefix or path. The [shared worker rules](../workers#saved-session-forks) apply. Wait for the source to settle. Only the last persisted branch is used for model context. The source project's **actual working directory** is shared, so coordinate file changes.
- Omit `workspace`, `fork` and `context_ids`. No sharding. Omit `model` to keep the saved model instead of worker and template defaults. To override it at launch, add `"model":"provider/model-id"` or `"model":"inherit"` for the coordinator's model. Omit `thinking` to keep the recorded effort independently of the model, or set it to `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. The effective model must be available in scope and support that effort, including any scope pin.
- Review **saved → effective** values before approving: the chosen provider receives the active history. Pi's replay rules apply; encrypted reasoning or checkpoints may be incompatible. Use the original model if necessary. `swarm model` cannot switch a saved-session worker after confirmation.
- Check the TUI/RPC confirmation carefully. The worker uses normal Swarm instructions, the coordinator's active collaboration and core tools (optionally narrowed by `agent`), `--no-approve` and no MCP, not the source terminal's permissions. **Reports and posts are public to the team.** Other members can wake the worker. Use Subagent instead when replies should not be posted to a shared board.

### Selected context and shared tasks

- Instead of copying a session, `swarm add` can take `context_ids` (1–8 active-branch user or assistant entry IDs, up to 16,000 characters total). Find IDs with `context_search` in [pi-history](../history). They are quoted as reference material for **each** new worker. Don't combine with `fork`. Share only content appropriate for the worker provider.
- With [pi-tasks](../tasks), enable `task_list` and `task_write`. `share_tasks: ["Build API", "Test API"]` grants access to those current tasks, not to future tasks with the same names. This is separate from the assignment strings in `tasks`. Workers use `swarm` actions `task_list`, `task_claim` and `task_complete`; the latter two take the current name in `task`. The host checks ownership and dependencies and never exposes notes. A rename preserves the grant. Stopping a worker does not reassign unfinished work: the coordinator can use `task_write` to reassign it.
- Without `share_tasks`, no worker can inspect or update the checklist through this interface. The normal OS permission model still applies.

### Shared messages

- **`post_message`** takes `message` (up to 4,000 characters), optional `channel` (default `general`) and optional `targets` (array of worker names). Ordinary posts never start a turn. Mentions and explicit targets are combined; a busy worker receives pending requests together after settling. A wake includes recent updates from subscribed and addressed channels. Subscriptions are filters, **not access controls**. Do not put secrets on the board.
- **Report previews:** `/prefs swarm` sets compact, ID-only or detailed notifications, routine completion delivery and compact preview length. Explicit mentions, errors and board entries remain available. By default, automatic coordinator notices, status and named waits show a single line (up to 96 characters for completion, 160 for alerts or failures). The reference is the board ID, not a second copy of the report. Use `read_board {"id":7}` with no other filters to fetch exactly the retained entry (up to 4,000 characters) before closing the team. IDs restart after close. An evicted ID returns an error, never a different report. This does not make the board private.
- **`read_board`** returns increasing message IDs within the current team. Discard old cursors after close. Without `since` it opens the newest page. To read forward, start with `since: 0` and continue with `since: nextSince`. Filter by `channel`, `author`, `mentions` or `subscribed: true`. `limit` defaults to 20, maximum 50 and about 32 KB per page. The board keeps 500 entries; `historyLost` flags a cursor older than the retained history. Tool responses are capped at 50 KiB.
- Workers can post, read, inspect `swarm` status, list channels and change **their own** subscriptions. The coordinator authenticates IPC requests by their source worker, not claimed author fields. Final answers and failures go to `general` without interpreting mentions in the text. A direct `@coordinator` alert substitutes for the usual completion notification. Waiting for the same result suppresses an extra coordinator turn.
- Duplicate posts by the same sender within five seconds are coalesced. Up to eight pending messages are batched per worker. To stop reply loops, each worker gets two peer-triggered wakes until the coordinator addresses it again. Unscheduled requests remain readable (`boardOnly`). Coordinator notifications are capped at 16 per user input. During a host turn, notifications share one batch at the next model step; an idle coordinator can still be woken. Cancelling the coordinator mutes further automatic wakes until the next input. Idle workers do not poll a model or request cache warming. Running workers, explicit wakes, and automatic follow-ups can incur model costs.

## Context and files

Workers start fresh unless `fork: true` copies the saved coordinator session or `session` copies another saved session. Forking can expose earlier conversation content to the selected worker model. For new workers a one-off model overrides the [user-selected worker model](../workers#default-model), then the template and coordinator. `agent: "reader"` requests only `agents/reader.md` under Pi's user agent directory. The Markdown body supplies extra instructions; optional `model` and `tools` frontmatter provide a default model and narrow the active built-in tools. `tools` accepts a list or comma-separated names. Explicit model selection takes priority. Project templates are not searched. Collaboration tools must also be active in the parent.

`workspace: "inherit"` (default) uses the same working directory. `share` creates a Git worktree with tracked local edits copied in; `branch` starts a clean worktree from HEAD on a separate branch. Neither isolated mode copies untracked files. These are working directories, **not security sandboxes**. Workers run as the local user with the selected tools. No merge is performed. Inspect `status` for paths and branches. On cleanup, check warnings for retained dirty or unmerged worktrees.

The live roster and board are in memory. Navigating to another session-tree leaf, replacing a session, reloading or quitting Pi shuts down the old team and releases its workspaces. Board history is not reconstructed from saved transcripts. Normal Pi session files and tool results may still contain messages and worker output.

To see activity in [pi-statusline](../statusline), enable **Busy swarm workers** in `/statusline`. Parked workers do not count.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
