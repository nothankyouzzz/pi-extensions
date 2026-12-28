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
- **`invoke_subagent`** — `type_name`, `role`, `prompt`, optional `workspace`, `model`, `fork`, `count` (1–10). Returns a `started` list with IDs, roles and directories once launched. `role` is the display name. Each copy gets its own conversation. There can be 16 live workers including idle ones, at most three levels deep.
- **`manage_subagents`** — `action: "list"` shows direct children and available types. `list_peers` shows siblings. `wait` watches `conversation_ids` or all direct children, with `wait_mode: "all"` (default) or `"any"` and `timeout_ms` (default 300000, maximum 600000). Timeout returns current statuses without stopping work. `kill` requires a list of child IDs; `kill_all` takes no IDs. Both stop entire selected subtrees.
- **`send_message`** — `recipient` and `message`. Use a direct child or sibling ID, `parent` from a worker, or `@children` to reach all direct children. Messages queue for busy workers and wake idle ones. After an unexpected exit, the runtime can resume the last saved worker session. Killed IDs cannot be resumed.

A worker's final answer goes to its immediate parent once. A direct message to `parent` replaces automatic delivery for that run. An active `wait` collects pending answers in the tool result instead of triggering another turn. Already delivered answers are not repeated. During a host turn, reports are combined after tool results and delivered to the very next model request. A reply can wake an idle parent. Nested workers steer a busy parent instead of waiting for the whole task to end. Automatic replies are limited to 8,000 characters, with a shared 12,000-character budget for waits; tool results are capped at 48 KB. Ask the same worker for more detail if needed.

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

## Workspaces and lifetime

`inherit` (default) uses the caller's working directory. Coordinate concurrent edits. `share` creates a separate Git worktree including tracked, uncommitted changes. `branch` starts a clean worktree on a new branch at HEAD. Neither copies untracked files. These modes require Git; changes are **not** automatically merged. Inspect the returned directories before integrating changes. Cleanup retains dirty or unmerged work and reports locations needing attention.

Cancelling a launch rolls back its batch. Aborting the parent run stops running workers; leaving the session, reloading or switching tree branches retires the whole roster. Live worker IDs are not restored across these boundaries. Saved session data follows Pi's storage settings.

Workers run under the same OS account as Pi. Tool selection and Git worktrees are **not sandboxes**. Workers still load installed user extensions and can read files outside a checkout. Only delegate within an environment whose files, permissions and network access are suitable for the task.

To show only busy workers in [pi-statusline](../statusline), enable **Busy subagents** in `/statusline`. No value is shown while the pool is idle.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
