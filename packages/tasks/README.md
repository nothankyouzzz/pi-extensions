# @nothankyouzzz/pi-tasks

A small local task checklist for a Pi session: titles, three statuses, optional owner, notes and real dependency checks. Use `/tasks` in the interactive TUI or let the coordinator model call `task_create`, `task_list`, `task_get`, `task_update` and `task_archive`. The extension starts no work, makes no model requests and writes no files.

## Commands and tools

| Entry | Effect |
| --- | --- |
| `/tasks [all\|pending\|in_progress\|completed\|blocked]` | Open the checklist with an optional initial filter. In RPC or print mode prints the same text report instead. |
| `/tasks archived` | Browse finished batches, newest batch first. In the panel, **a** toggles the archive. |
| `/tasks archive` · `task_archive {}` | Move just the completed items in a mixed batch to the archive early. Never deletes data. |
| `/tasks restore t2` | Reopen one archived task as pending. Equivalently press **s** there, or use `task_update` with that ID and `status: "pending"`. Normal dependency checks apply. |
| `task_create` | Create a task: `title` (required), optional `status`, `owner`, `notes`, `dependencies`. |
| `task_list` | List current work (or previous batches with `archived: true`), optionally filtered by `status`, `owner` (case-insensitive) or `blocked` (`true`/`false`). Returns `limit` tasks (default 20, max 50) from `offset` (default 0); when more match, the response shows the range, includes `pagination.nextOffset` in `details`, and explains how to request the next page. List responses are bounded and omit notes; use `task_get` for one task's full details, including tasks outside the current page. |
| `task_get` | Show one task with owner, dependencies and their statuses, dependents and notes. |
| `task_update` | Change `title`, `status`, `owner`, `notes` or `dependencies` (replaces the list). An empty `owner` or `notes` clears it; an empty `dependencies` clears blockers. |

While any task is unfinished, the panel keeps its completed siblings and progress visible. By default, when all are done the batch closes automatically: the live panel, footer and activity clear. The next task starts a fresh batch. The archive is a view, not a separate graph. Completed dependencies still satisfy new tasks, and `task_get` and explicit worker shares still resolve the same IDs. For compatibility, `task_list` with `status: "completed"` searches across batches unless `archived` is explicitly true or false.

Change the default `/tasks` filter or turn off automatic archiving in `/prefs tasks`. This affects future completions, not the archive in old sessions. Explicit `/tasks archive` still works.

Task IDs are short stable strings such as `t1`, `t2`. New IDs increment on the active branch; a removed ID is not reused on the same branch.

Allowed statuses are exactly `pending`, `in_progress` and `completed`. `owner` is free-form text (for example `Alice` or `worker-2`) and is not checked against running workers. Limits: title 200 characters, owner 80, notes 4000, up to 100 dependencies.

Use `/tasks add <title>` to create a pending task directly in the terminal without sending a model request. Select the item in `/tasks` and press **s** to advance it.

## Dependency rules

- Every dependency must name an existing task. Self-dependencies and cycles are rejected with the offending path.
- A blocked task may remain `pending`. It cannot move to `in_progress` or `completed` until every dependency is `completed`; the error lists the blocking tasks and their statuses.
- Completing a blocker does not change dependent tasks. Call `task_update` for each dependent when the work actually advances.
- Moving a task back to `pending` or `in_progress` is rejected while any dependent is `in_progress` or `completed`.
- A failed validation or storage error writes no entry and leaves the checklist unchanged.

`/tasks` in the TUI:

- **↑/↓** or **j/k** select a task; **PgUp/PgDn** page; **Home/End** jump; the mouse wheel moves the selection. In details, **↑/↓** changes task and **PgUp/PgDn** scrolls long notes.
- **f** cycles filters: All, Pending, In progress, Completed, Blocked. Blocked shows incomplete tasks with unfinished dependencies.
- **Enter** or **d** opens details and returns to the list.
- **s** advances the selected task `pending → in_progress → completed → pending` through the same validation and persistence path as `task_update`. Rejected transitions show the reason and change nothing.
- **Esc** goes back from details or closes the list. **q** and **Ctrl+C** close the whole panel. Viewing or closing never writes entries.

Narrow terminals and CJK text use terminal column width, not string length; lines are truncated or wrapped to the available space.

## Storage and session lifecycle

Changes are saved as Pi custom session entries with custom type `tasks`. Each entry is versioned (`version: 1`) and records one `create`, `update`, `remove` or explicit `archive` operation. Automatic boundaries are inferred during replay, including for old sessions, without rewriting the log. No prompts, tool output or notes are copied elsewhere.

- On `session_start`, `session_tree` and `session_compact`, the checklist is rebuilt by replaying only the entries on the active branch (`sessionManager.getBranch()`), in root-to-leaf order. This covers reload, `/tree`, compaction, `/fork`/`/clone` and resumed sessions. Branch switches revoke the shared worker service handle and offer a fresh one for the new branch; compaction keeps the same handle.
- Compaction entries are ignored, so tasks created before a compaction boundary remain part of the active branch checklist after reload.
- Malformed or unknown entries are skipped; they do not block later valid operations.
- `session_shutdown` clears in-memory state, the status slot and activity events. A new or empty session starts with an empty checklist; old tasks never leak into it.
- After session shutdown, tool and command calls for that runtime fail until a new session starts.
- Storage lives only in the Pi session. There is no `tasks.json`, network call or cross-session database.

## Footer and activity integration

TUI coordinator sessions publish optional display metadata; workers, RPC, JSON and print modes publish none.

- Statusline slot `statusline:tasks` (component ID `tasks`) shows progress such as `2/5 done`, adding `· 1 active` and `· 1 blocked` when nonzero. It is cleared when the checklist is empty or the session shuts down. Configure `tasks` with [pi-statusline](../statusline/README.md).
- Activity events use generic labels such as `Task t1`. State is `pending` (ready or blocked), `running` or `done`. Pending work does not generate an attention notification.
- On `session_start` and `session_tree` the activity cache is cleared and the current active branch is republished, because live activity consumers reset on those events. Compaction keeps the cache; changes since the previous refresh (including dependents whose blocked/ready detail changed) are emitted. Shutdown emits generic `removed` events for live entries. `activity_list` therefore sees only bounded display metadata such as `{"source":"tasks","id":"t1","label":"Task t1","state":"running","detail":"ready"}`.

Workers (`isWorker()`, including `PI_AGENT_ROLE=worker`, `PI_SUBAGENT_ID` and `PI_SWARM_MEMBER`) register no task tools, no `/tasks` command and no TUI activity, so they cannot edit the coordinator checklist directly.

## Scoped worker access over host IPC

For [pi-swarm](../swarm/README.md) `share_tasks`, the coordinator session offers a scoped `TaskAccess` handler through `offerTasks()` from `@nothankyouzzz/pi-contracts/tasks` and withdraws it on `session_shutdown`. Workers never receive the task store, an arbitrary patch function or notes.

- `list` returns only titles, statuses, owners and blocked flags for explicitly shared IDs.
- `claim` moves a pending, unblocked, unowned-or-own task to `in_progress` with owner `@<worker>`.
- `complete` completes an `in_progress` task owned by that same `@<worker>`; dependencies are re-checked through the normal rules.
- The check and commit run synchronously in the coordinator runtime; two workers cannot both claim a task, and ownership changes do not reassign unfinished work automatically.
- Every accepted claim or completion is a normal `tasks` entry and updates activity and statusline as a coordinator change.

From the coordinator, enable `pi-tasks` and keep `task_list`/`task_update` active, create the tasks, then share specific IDs when adding workers:

```json
{ "action": "add", "name": "reader", "brief": "Check the parser", "share_tasks": ["t1", "t2"] }
```

Each worker uses the `swarm` tool with actions `task_list`, `task_claim` and `task_complete` (the latter two take `task_id`). The host checks ownership and dependencies and never exposes notes. Only the listed IDs are accessible; unlisted IDs return "Task not shared with this worker."

Branch navigation (`/tree`) revokes any captured service handle from the previous branch, even if the new branch reused the same task IDs. Fetch a fresh handle with `sharedTasks(pi)` or share tasks again after switching branches. Compaction does not revoke the handle. Stopping a worker does not reassign unfinished work; the coordinator can use `task_update` to reassign it.

## Limits

- No delete tool is exposed; removing a task is not part of the coordinator API. `remove` entries are understood for forward compatibility.
- There is no multi-user locking beyond the `@<worker>` owner check in shared-task claims, no reassignment on worker stop and no background syncing.
- Activity watchers see only generic task IDs, state and blocked/ready detail; task titles, owners and notes stay in task tools, the TUI and session entries. `task_list` caps its response with pagination (default 20, max 50 tasks, blocker summary capped at five IDs per line) while `task_get` reads any task in full.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
