# @nothankyouzzz/pi-tasks

One editable plan per Pi session branch. Tasks describe work; they do not execute commands, spawn workers or start model requests. Run `pi install ./packages/tasks` from the built [workspace](../../README.md), then `/reload` when idle.

## Edit a plan

The coordinator has two tools, `task_write` and `task_list`. Submit a plan in one call:

```js
task_write({ add: [
  { name: "Design API", status: "in_progress" },
  { name: "Test API", dependencies: ["Build API"] },
  { name: "Build API", dependencies: ["Design API"] }
] })
```

Then submit only what changed:

```js
task_write({
  update: [
    { name: "Design API", status: "completed" },
    { name: "Build API", status: "in_progress", rename: "Implement API" }
  ],
  add: [{ name: "Document API", dependencies: ["Implement API"] }]
})
```

Every write validates the final plan, writes at most **one** session entry and returns the current checklist. Validation or persistence failures leave the live state unchanged. There is no need to read before each edit.

- Names are plain, single-line text (up to 200 characters), trimmed, case-sensitive and unique in the current batch. No IDs are needed. `add`, `update` and `remove` each accept up to 100 items. `remove` is an array of names. A task cannot be targeted twice in one edit.
- `update` and `remove` select by the original name. Explicit `dependencies` use the final names, including new or renamed tasks in this write. A rename preserves existing references. Remove a referenced task only if its dependents are removed or updated in the same patch.
- Status is `pending` (default), `in_progress` or `completed`. A task cannot start or finish with incomplete dependencies. Cycles, missing dependencies and reopening a blocker of active or finished work are rejected. Completing a blocker never starts another task automatically.
- Optional `owner` (80 characters), `notes` (4000) and `dependencies` (100) replace the corresponding fields. Clear them with `""`, `""` and `[]` respectively.
- `task_list({})` reads the current checklist only. Lists omit notes and return up to 50 tasks; use `offset` for another page. `task_list({ name: "Test API" })` includes notes, dependencies and dependents for one task.

When the last unfinished task is completed or removed, the batch closes. The current list, statusline and activity clear together. The next addition starts a new batch and can reuse previous names. Completing the last task and adding pending work **in one write** keeps the batch open.

## User commands

- `/tasks [all|pending|in_progress|completed|blocked]` opens the panel or shows a text report outside the TUI. Choose the initial filter in `/prefs tasks`.
- `/tasks add <name>` adds a pending item without calling a model.
- `/tasks archived` reviews completed batches, newest first. The archive is read-only. Removed items are not completed tasks.

Use **↑/↓**, **j/k**, page keys, **Home/End** or the wheel to navigate, **f** to filter, **Enter/d** for details, **s** to cycle a current task's status, **a** to switch between current and archived tasks, **Esc** to go back and **q** to close. All edits use the same validation as the tools.

## Sharing with Swarm

With both task tools active, share named items when launching [Swarm](../swarm) workers:

```json
{ "action": "add", "name": "reader", "brief": "Check the API", "share_tasks": ["Test API"] }
```

Workers receive no coordinator tools. Use `swarm` actions `task_list`, `task_claim` and `task_complete`. Supply the current name in `task` to claim or complete. Only explicitly shared names, statuses, owners and blocked flags are visible. The host resolves names to stable internal identities once, so renames preserve access but deletion, closure and recreation do not. Claim and completion are synchronous host edits. Only the claiming worker can complete its item; stopping a worker does not reassign unfinished work.

## Lifecycle

Version 2 `tasks` custom entries contain atomic patches. Live writes and replay use the same state transition. The retired `archive` preference accepts its original On/Off values for compatibility, but no longer changes behavior. Existing v1 operations, including historical archive boundaries, replay without rewriting the log. Duplicate legacy titles in an active batch receive deterministic suffixes. Reload, compaction, fork and navigation reconstruct the active branch only. Branch changes and shutdown revoke worker access; compaction keeps it. There is no separate database or project file.

Only coordinator TUI sessions publish the optional `statusline:tasks` counter and generic activity records. The activity bus carries no names, notes or owners. Task data and tool results are ordinary session data; do not put secrets in them.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
