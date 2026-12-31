# @nothankyouzzz/pi-plan

Plan read-only before implementation. `/plan` narrows the model-facing tool set to a small read-only allow-list, blocks every other `tool_call`, and lets the user approve the proposed plan explicitly before read-only mode ends.

From the [source checkout](../../README.md), run `pnpm build`, then `pi -e ./packages/plan`.

```text
/plan                 Enter plan mode
/plan on              Enter plan mode
/plan off             Leave plan mode (full tools return on the next message)
/plan Refactor auth   Enter plan mode and prefill the editor (does not send)
```

In the interactive TUI, `/plan <task>` preserves an existing editor draft and appends the task on a separate paragraph. Other hosts enter read-only mode without editing the draft: Pi cannot read the current RPC editor contents. The command never submits the editor or starts a model turn.

## Read-only plan mode

While plan mode is active, `before_agent_start` filters that run's declared tools so the model sees only:

`read`, `ls`, `find`, `grep`, `ask_question`, `context_search`, `context_read`, `context_stats`, `task_list`, `change_summary` and `present_plan`.

The extension filters each planned run and blocks non-allowed tool calls, including nested calls. It restores the previous tool list after the run settles so a reload does not inherit a temporary list. Approval does not grant write access to another tool in the same batch.

With Codemode `on`, Plan carries forward the normal hidden declarations so Pi does not reveal script-only tools in earlier messages. Current instructions stop advertising scripts. On providers that support incremental tool changes, the switch can append to the existing request prefix. This does not guarantee a cache hit. Codemode `only` also hides readers such as `read`; Plan makes selected readers available directly rather than preserving that prefix.

## Approval and review

`present_plan` shows the proposed plan in a scrollable review panel and asks **Approve**, **Revise** or **Cancel**. The default choice is Cancel; approval requires deliberately selecting Approve and confirming.

| Key | Action |
| --- | --- |
| ← / → or Tab / Shift+Tab | Change choice |
| Enter | Confirm the highlighted choice |
| ↑ / ↓, PgUp / PgDn, Home / End, wheel | Scroll the plan |
| Esc | Cancel the review |

- **Approve** is the only review decision that ends read-only mode. It switches plan mode off immediately. Because tool filtering applies to the current run, full tools return on the next user message/run; the extension does not start a turn by itself.
- **Revise** and **Cancel** (and Esc/abort) keep plan mode active.
- Only the user's explicit `/plan off` or an approved review ends plan mode. Changing session branch or session lifecycle resets the in-memory state.
- Branch navigation, session start/shutdown or `/plan off` while a review is open aborts that review and clears its pending approval. A late result returns `status: "stale"` as an error and cannot approve or change a later plan session.
- The review dialog requires the interactive Pi TUI. In print, JSON or RPC hosts `present_plan` returns `status: "unavailable"` as an error and plan mode remains on; use `/plan off` to exit.

## Lifecycle and integrations

- Plan mode is in memory for the current session/branch and is not persisted across process restarts. `session_tree`, `session_start` and `session_shutdown` reset it and clear its statusline and activity entry.
- A cold resume or tree switch to a branch ending on a Plan run can restore the recorded read-only tool list in Pi even though Plan mode itself resets. Plan never re-enables tools from old messages. For a different loadout, select tools explicitly or start a fresh session.
- Activity transitions use `publishActivity` with source `plan`, id `current` and static labels/details only (no plan text or user content): `running`, `waiting`, `done` on approval, and `removed` on exit/reset. A stale review does not emit `done`.
- Tool results use concise status details: `approved`, `revise`, `cancelled`, `invalid`, `unavailable` or `stale`.
- The footer statusline publishes `plan` while active via `statusline.publish` and clears it when inactive.
- Workers (`isWorker()`) skip registration entirely.

## Limitations

This is **not a sandbox**. It controls the model-facing tool declarations and `tool_call` events in the main agent only. Allowed tools can still read any file, conversation context or Git data the Pi process can access; `change_summary` may run local read-only Git commands. User-initiated shell (`!`), other extensions' own internal work, hooks and OS permissions are not restricted. The block reason names only the blocked tool; plan content is displayed locally by the review panel and is not added to activity or statusline metadata.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
