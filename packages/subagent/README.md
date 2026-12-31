# @nothankyouzzz/pi-subagent

Delegate a task to another local Pi conversation. Keep working while it runs, collect its reply, and send follow-ups to the same worker without repeating the context. No swarm extension or external coordinator is required.

```sh
# After pnpm install and pnpm build at the workspace root:
pi install ./packages/subagent
```

Use Pi 1.12 with Node 24 or newer and `pi` on `PATH`. Start in a project you have reviewed and trusted in Pi (`/trust`). Each worker uses a separate Pi process and model session. Its requests, including follow-ups, may incur charges. Idle workers do not poll or request prompt-cache warming.

## Try it

Ask Pi: “Define a read-only reviewer. Have it check the docs against the implementation. While it works, outline the release notes. Wait for the review, then ask the same worker to verify the outline.”

Use **`/subagents`** in the terminal for the live roster. Move with Pi's selection keys or `j`/`k`. **Enter** opens the selected worker's full-screen conversation, not another summary. Pi renders user messages, streaming Markdown, tool calls and results. The header identifies the worker; the footer shows its directory, model and reasoning level.

- Scroll with ↑/↓, Page Up/Down, Home or the mouse wheel. **End** resumes following the latest output. Use Pi's tool expansion key (normally **Ctrl+O**) to expand or collapse output.
- **m** opens a Pi editor for a direct child; Enter submits a follow-up, Esc discards the draft. Nested workers can only be messaged through their parent.
- **Esc** returns to the selected row. **q** closes the viewer. Neither stops work. Use **x** and confirm to stop a worker and its descendants.
- This is a [bounded local preview](../workers#live-preview), not a switch into another Pi session. Viewing it never starts a model request.

## Tools

- **`define_subagent`** — `name`, `description`, `system_prompt` and optional boolean `enable_write_tools`, `enable_subagent_tools`, `enable_mcp_tools`. All three default to false. Definitions are saved on the active Pi session branch, not written to your agent directory. Workers inherit a snapshot; types they define are local to their subtree.
- **`invoke_subagent`** — `type_name`, `role`, `prompt`, optional `workspace`, `model`, `speed`, `fork`, `context_ids`, `count` (1–10) or [`session`](#continue-a-saved-session) with optional `thinking`. Returns a `started` list with IDs, roles and directories once launched. `role` is the display name. Each copy gets its own conversation. There can be 16 live workers including idle ones, at most three levels deep. `context_ids` is an optional list of 1–8 session entry IDs from `context_search` on the caller's own active branch. Only the explicitly selected visible user and assistant text is quoted (up to 16,000 characters), appended to the initial task as clearly marked reference data that must not be treated as instructions. It excludes tool calls and results, images, private thinking, system and custom messages, compaction and branch summaries. It is available only for direct top-level launches and cannot be combined with `fork`; invalid, non-active, duplicate or oversized selections are rejected before any worker starts. The quoted messages still reach the selected worker model, so select only context appropriate for that model.
- **`manage_subagents`** — `action: "list"` shows direct children and available types. `list_peers` shows siblings. `wait` watches `conversation_ids` or all direct children, with `wait_mode: "all"` (default) or `"any"` and `timeout_ms` (default 300000, maximum 600000). Timeout returns current statuses without stopping work. `kill` requires a list of child IDs; `kill_all` takes no IDs. Both stop entire selected subtrees.
- **`send_message`** — `recipient` and `message`. Use a direct child or sibling ID, `parent` from a worker, or `@children` to reach all direct children. Busy workers receive messages as steering at their next tool or model boundary; idle workers are woken. After an unexpected exit, the runtime can resume the last saved worker session. Killed IDs cannot be resumed.

A worker's final answer goes to its immediate parent once. A direct message to `parent` replaces automatic delivery for that run. An active `wait` collects pending answers in the tool result instead of triggering another turn. Already delivered answers are not repeated. During a host turn, reports are combined after tool results and delivered to the very next model request. A reply can wake an idle parent. Every `send_message` delivery steers a busy recipient instead of waiting for its whole task to end. Automatic replies are limited to 8,000 characters, with a shared 12,000-character budget for waits; tool results are capped at 48 KB. Ask the same worker for more detail if needed.

## Request a faster worker

On explicit request, pass `speed: "fast"` or `speed: "ultrafast"` on a top-level launch, including a saved-session fork:

```json
{"type_name":"self","role":"Reader","prompt":"Review the migration.","speed":"fast"}
```

This may cost more. Omit `speed` or set `speed: "standard"` for normal requests. Each copy and its follow-ups use that choice; nested workers neither inherit nor request acceleration. The coordinator's `/speed` preference is independent. Install a supported provider such as [pi-openai](../openai#worker-speed) in the worker's Pi environment. An unavailable tier fails the launch before prompting. A requested tier is not a guarantee of server delivery.

## Continue a saved session

Ask Pi to delegate from another session by its ID, an unambiguous prefix, or a `.jsonl` path. Get the ID or file path from `/session` in the source conversation. The worker continues a **separate copy** in the source project's directory. It does not take over a terminal, append to the original, or merge the new messages back.

Example `invoke_subagent` arguments:

```json
{
  "type_name": "self",
  "role": "Astra",
  "session": "019b6f93-5b13",
  "prompt": "Continue the migration we discussed. Check the last failing test first."
}
```

Confirm the source, project, model, effort and delegated tools in Pi's TUI or RPC client. Print and JSON modes cannot approve. Only confirm for a trusted project and history: the full tree is copied locally, the last saved branch goes to the worker model under Pi's normal context and compaction rules, and replies can reach the coordinator's model. **The working directory is shared**, not a worktree. Coordinate edits with anyone using the original.

Use the returned `started[0].id` (not the source session ID) for `send_message` and `manage_subagents`:

```json
{ "recipient": "sub-1234567890", "message": "Now run the full test suite." }
```

```json
{ "action": "wait", "conversation_ids": ["sub-1234567890"] }
```

- Only direct, single-worker launches support `session`. Omit `workspace`, `count`, `fork` and `context_ids`. Use `fork: true` instead to copy the coordinator itself. You cannot change the saved project's directory.
- Omit `model` and `thinking` to use the saved branch's values, not the worker or profile defaults. Override either independently, e.g. add `"model": "provider/model-id", "thinking": "high"` to the launch above. `model: "inherit"` selects the coordinator's model but keeps the saved effort. `thinking` requires `session`; use `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Unavailable models, unsupported effort and conflicting scope pins are rejected.
- Review **saved → effective** values before approving. A different provider receives active history and may not support encrypted reasoning or checkpoints. Pi handles replay; if incompatible, use the original model.
- Standard Pi filenames are searched in the active session directory, the agent's per-project `sessions/` directories and `worker-sessions/`. Exact IDs take precedence over prefixes. For custom names or locations use an absolute path, `~/…` or a path relative to the coordinator. Use a regular Pi v3 file up to 512 MiB ([streaming limits](../workers#saved-session-forks)) with an existing working directory, an assistant response and a recorded or explicitly supplied thinking level. Wait for the source to settle: unsaved TUI state is not captured, and changes during confirmation invalidate the request.
- History is context, **not a grant of permissions**. The normal worker system instructions, selected profile, caller-limited tool allowlist, `--no-approve` and MCP policy apply, not the original terminal's startup flags or approvals. For example, `self` can include shell and edits even if the source was read-only. Choose a restricted profile when needed.
- Pi has no exclusive cross-process session writer lock. The plugin validates the original in a streaming pass and publishes a private copy with a new Pi ID only after confirmation. The child opens only that copy, never the source. A second launch creates another independent copy. `started` and `manage_subagents` list report `forked_from` (source ID) and `session_file` (worker copy under the agent's `worker-sessions/`, outside normal `pi -c` selection). A worker restart resumes only that copy. Stop the worker with `kill` before opening its copy with `pi --session <session_file>`. The copy stays on disk after shutdown; remove it yourself when no longer needed.

## Worker types and permissions

`self` uses the caller's active Pi core tools. For reusable profiles, place regular Markdown files in `agents/` under Pi's **user agent directory** (normally `~/.pi/agent/agents/`). Reload Pi after edits. Project `.pi/agents` directories are not searched.

```markdown
---
name: proofreader
description: Check documentation for broken examples and inconsistent terminology
tools: [read, grep, find, ls]
model: inherit
---
Report concrete discrepancies with file locations and proposed fixes.
```

Provide a name (letter first, then letters, numbers, `_` or `-`, up to 48 characters), a one-line description and a Markdown instruction body. `self` is reserved. Files over 64 KiB, symlinks, invalid definitions and duplicate names are skipped.

- A **user Markdown file** without `tools` inherits the caller's active core tools, including shell and file edits. A CSV string or YAML list restricts the core tools. Set `enable_write_tools: false` to exclude `bash`, `powershell`, `write` and `edit`. In contrast, a **model-defined type** starts with only active reading and communication tools.
- Workers can communicate and list peers when those tools are active. Opt into nested delegation or MCP with `enable_subagent_tools: true` or `enable_mcp_tools: true`. Each generation is limited by its parent. The host checks both request shape and caller identity; workers cannot manage siblings or ancestors. MCP includes eligible indirect tools and can have side effects independently of write access.
- Omit `model` to use the [user-selected worker model](../workers#default-model), then the profile or the caller. A one-off `provider/model` or `inherit` takes priority. Nested workers must inherit their caller's model. `fork: true` copies the caller's saved conversation, which can include sensitive history. By default the worker starts fresh.

### Built-in verifier

`verifier` is a built-in profile available in every session without creating a file in your agent directory. It is never started automatically: invoke it explicitly with `invoke_subagent` and `type_name: "verifier"`. It excludes shell, write/edit, MCP and nested-agent tools; it can only read local files (`read`, `find`, `ls`, `grep`) and use the normal messaging tools. `manage_subagents` can list available types and peers, but invoking or defining workers is not delegated.

Because the verifier cannot run commands itself, the caller runs checks in an isolated project and provides the evidence: the original requirement and acceptance criteria, exact commands, working directory, versions, exit status, relevant output or screen state, artifact paths, before/after results, and cold-start and warm `/reload` observations where relevant. The verifier inspects local files and that evidence, reports observed versus inferred results, names missing checks and remaining limits, and must not fabricate or simulate results. Do not rely on it alone if you did not capture the necessary checks.

A user Markdown profile named `verifier` in `agents/` overrides this built-in profile, like other user profiles. `self` remains reserved, and `define_subagent` cannot replace an existing type.

### Built-in reviewers

Five opt-in reviewer profiles share the same read-only baseline as `verifier` (no shell, write/edit, MCP or nested-agent tools):

- `correctness` — behavior, edge cases, error paths and lifecycle regressions.
- `compatibility` — APIs, persisted or session state, reload/upgrade, existing callers and defaults.
- `tests` — missing coverage, weak assertions, misleading mocks, isolation and flakiness.
- `performance` — unbounded work, leaks, repeated I/O and scaling risks.
- `simplification` — avoidable complexity, duplication, fragile state and control flow.

Select a role explicitly with `invoke_subagent` and `type_name`, for example `type_name: "correctness"`. These profiles are never started automatically. Each asks for findings with locations, reproduction or a concrete failure scenario, impact and confidence. Use the [review-change](../workflows/skills/review-change/SKILL.md) skill to pick only the roles a change's risk justifies, default to a solo review and require explicit delegation for workers. User Markdown profiles with these names override the built-ins as usual.

## Workspaces and lifetime

`inherit` (default) uses the caller's working directory. Coordinate concurrent edits. `share` creates a separate Git worktree including tracked, uncommitted changes. `branch` starts a clean worktree on a new branch at HEAD. Neither copies untracked files. These modes require Git; changes are **not** automatically merged. Inspect the returned directories before integrating changes. Cleanup retains dirty or unmerged work and reports locations needing attention.

Cancelling a launch rolls back its batch. Aborting the parent run stops running workers; leaving the session, reloading or switching tree branches retires the whole roster. Live worker IDs are not restored across these boundaries. Saved session data follows Pi's storage settings.

Workers run under the same OS account as Pi. Tool selection and Git worktrees are **not sandboxes**. Workers still load installed user extensions and can read files outside a checkout. Only delegate within an environment whose files, permissions and network access are suitable for the task.

To show only busy workers in [pi-statusline](../statusline), enable **Busy subagents** in `/statusline`. No value is shown while the pool is idle.

In a worker preview use Tab / Shift+Tab for the next or previous peer. Each draft and scroll position belongs to one recipient. Esc discards the active draft; closing the preview ends its draft cache.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
