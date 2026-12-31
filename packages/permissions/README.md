# @nothankyouzzz/pi-permissions

Opt-in, scoped allow / ask / deny rules for Pi tool names and effect groups. The extension observes `tool_call`, explains which rule matched, and blocks denied or unconfirmed calls. It is a tool filter and audit aid, **not** an OS sandbox. No rules are active until you add them.

From the [source checkout](../../README.md), run `pi -e ./packages/permissions`, or install the package and `/reload`.

## Commands

```text
/permissions [list]
/permissions add <allow|ask|deny> <tool> [session|project] [reason]
/permissions remove <tool> [session|project]
/permissions help
```

- The scope defaults to `session`. `project` must be chosen explicitly and requires the current project to be trusted.
- `<tool>` is an exact Pi tool name such as `bash`, `write`, `read` or `mcp__docs__search`. Wildcards, patterns and spaces are rejected; matching is case-sensitive. The worker group distinguishes launching a team from inspecting it.
- `[reason]` is optional trailing single-line text (up to 200 characters) shown in the matched-rule explanation. Do not put secrets in a reason: it appears in prompts and block messages.
- `/permissions list` shows session rules, project rules (or why they are ignored/unavailable), and a reminder that rules are not OS isolation.
- `/permissions remove` with no matching rule is a warning, not an error. Invalid commands change nothing.

Examples:

```text
/permissions add deny bash Shell is disabled in this session
/permissions add ask write Confirm every file write
/permissions add allow read
/permissions add deny write project No project edits without review
/permissions remove write project
```

## Evaluation

Per name, a session rule overrides the project rule. The most restrictive matching name or group wins (deny, then ask, then allow). A direct allow does not bypass a denied group.

| Group | Covered operations |
| --- | --- |
| `shell.execute` | Bash, PowerShell and job_start, including /loop preflight and verify's nested jobs |
| `filesystem.read` | read, ls, find, grep, change_summary, verify and workspace batch reads/edits |
| `filesystem.write` | edit, write and workspace batch edits |
| `worker.spawn` | invoke_subagent and swarm add |

Workspace tools inherit the applicable read and edit rules. Artifact calls inherit the source tool's rule. These are known tool effects, not inferences about shell scripts or third-party code.

With no matching rule, the tool follows normal Pi behavior. Rules never mutate tool input, activate tools or add rules on their own.

| Rule | Result |
| --- | --- |
| `deny` | Blocks with `Blocked by permissions: Matched deny rule for tool "…" (<scope> scope)…` |
| `ask` | In the interactive Pi TUI, asks for one-call approval; **No** or cancel blocks. Approval does not save a new rule. |
| `allow` | Passes through silently; it does not override another extension or native check. |

- In a noninteractive host (`ctx.mode !== "tui"`, `!ctx.hasUI`) or a worker, every `ask` rule blocks immediately and no dialog is shown.
- An `allow` rule never turns a blocked call into an allowed call. Other `tool_call` handlers (for example [plan](../plan)) and Pi's native tool validation still run; returning no result from this extension only skips its own decision.
- `ask` approval or block outcomes include the matched action, tool name, scope and optional user reason. An aborted call blocks. If the session resets while a confirmation is pending, the stale confirmation blocks and cannot affect the new session.

## Project rules

Project rules live in `.pi/permissions.json` in the current working directory (using Pi's `CONFIG_DIR_NAME`):

```json
{
  "version": 1,
  "rules": [
    { "tool": "write", "action": "deny", "reason": "No project edits without review" }
  ]
}
```

- The file is read only when `ctx.isProjectTrusted()` is true and is loaded at `session_start` and on `/permissions`. Untrusted projects are ignored and never read; `/permissions` reports that project rules are ignored.
- Duplicate tools, unknown fields, invalid actions, invalid tool names, invalid reasons and unsupported versions are rejected. A malformed or unreadable trusted file fails closed: unmatched tool calls block with a load-error reason until the file is fixed or removed. Explicit session rules still take precedence for their tools.
- Only `/permissions add` or `remove` with `project` scope writes the file, atomically through `@nothankyouzzz/pi-contracts/preferences`. Startup, listing, approvals and session rules never write it. Editing project rules while the file is malformed is refused until it is fixed.
- There is no global/user-level permissions file.

Session rules are in memory only, cleared on `session_start` and `session_shutdown` (including reload, resume, new or fork). Project rules persist on disk and reload from the new session's working directory. A branch change (`session_tree`) keeps both; rules are not branch-specific.

## Workers and host reuse

- `tool_call` enforcement is registered in workers too. Project rules apply in a worker only if that worker process loads this extension and reports its project as trusted; parent session rules are in-memory and are **not** propagated to child processes. Worker launch often uses `--no-approve`, so `isProjectTrusted()` can be false there and project rules will not load. Install this extension as a user extension and run trusted projects when workers need project rules.
- Workers cannot register or use `/permissions`; `ask` rules always block in workers because no interactive approval is available.
- The package is loaded separately in every Pi process. Tool selection or worktrees are not sandboxes; workers share the OS account.

### Reusable host policy for LOOP

`src/policy.ts` is dependency-free and re-exported from `src/index.ts`. Other extensions can evaluate the same rules without invoking `/permissions` command parsing:

```ts
// From packages/<yours>/src/*.ts in this checkout:
import { createHostPolicy, evaluatePermission, blockReason } from "../../permissions/src/policy.ts";

// Snapshot: pure evaluation, exact tool name. "allow" with no rule means normal Pi behavior.
const decision = evaluatePermission(
  { session: [{ tool: "bash", action: "ask", scope: "session", reason: "Confirm shell" }], project: [] },
  "bash",
);
if (decision.action === "deny") return { block: true, reason: blockReason(decision, "deny") };

// Or own a mutable session/project policy:
const host = createHostPolicy({ project: [] });
host.add("session", "write", "ask", "Confirm writes");
host.evaluate("write"); // { action: "ask", rule: {...}, reason: "Matched ask rule ..." }
```

`createHostPolicy()` exposes `evaluate(toolName)`, `rules(scope?)`, `add(...)`, `remove(scope, tool)`, and `replace(scope, rules)`. `parseProjectFile` / `serializeProjectFile` validate and write the versioned project format. A host must still make its own noninteractive decision: block `ask` when it cannot get explicit interactive approval, and never let `allow` override its own checks. The policy object is a snapshot/helper, not OS enforcement.

### Background jobs

Agent starts and stops use the same `tool_call` rules as any other tool. Rules for `bash`, `job_start` and `job_stop` are independent. To cover all three shell execution paths, use `/permissions add ask shell.execute`. For `ask`, the local dialog includes the requested command and directory or the job id. This preview does not affect rule matching or enter block messages. [Jobs](../jobs) still requires a trusted interactive project.

**Renamed tools:** Rules for `monitor_start` and `monitor_stop` apply to `job_start` and `job_stop`. `job_status` inherits `monitor_list` and `monitor_read`; `task_write` inherits `task_create`, `task_update` and `task_archive`; `task_list` inherits `task_get`. A session rule for the new tool takes precedence over project rules. Old session rules override only their original operation; combined restrictions use deny before ask before allow. No stored file is migrated or overwritten. If status requires approval or is denied, automatic results omit command text and logs.

### Scheduled job command check (LOOP)

For optional scheduled shell jobs, the extension offers the same rule check on Pi's event bus channel `pi.job-permission.v1`:

```ts
// From packages/<yours>/src/*.ts; the extension must be loaded in this Pi process.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JOB_PERMISSION_CHANNEL } from "../../permissions/src/index.ts";

let check: ((ctx: ExtensionContext) => { decision: "allow" | "ask" | "deny"; reason: string }) | undefined;
pi.events.emit(JOB_PERMISSION_CHANNEL, (offer) => { if (typeof offer === "function") check = offer; });
const result = check?.(ctx); // synchronous, evaluates the exact `job_start` tool rule
```

The callback takes the current `ExtensionContext`, refreshes trusted project rules for that context, and evaluates the existing session/project rule for exact tool `job_start`. It returns `allow`, `ask` or `deny` with a reason explaining the matched rule, or `{ decision: "allow", reason: "No explicit rule" }` when no rule matches. A malformed trusted project file returns `deny` with the load error. It does not read commands, execute anything, save rules or grant powers. The scheduler still requires its own explicit approval for every batch; an `ask` or `deny` rule prevents the next automatic launch. Add rules with `/permissions add ask job_start confirm scheduled jobs` (or `deny` / `allow`).

## Limits

- Only Pi `tool_call` events are filtered. User `!` shell commands, hooks, other extensions' internal work, provider requests, process spawning outside tools, and OS permissions are not covered.
- Rules select tools or known capability groups, not shell text, path patterns or network targets. `allow bash` allows every bash call; `deny write` blocks every write tool call. No shell parsing or path matching is attempted, and nothing here is a security boundary.
- An allowed tool can still do anything its own implementation allows. The extension never grants a new capability, never changes the active tool list and never executes commands.
- Block reasons include only the matched tool name, action, scope and user-provided reason (or load-error summary), not tool input or file contents.

## Tests

```sh
pnpm --filter ./packages/permissions check
pnpm --filter ./packages/permissions test
```

Tests use temporary directories and a fake extension host. They cover exact matching and precedence, strict project-file validation, command add/list/remove, explanations for deny/ask decisions, noninteractive and worker ask blocking, stale in-flight confirmations, fail-closed malformed project files, project trust and no automatic writes, pass-through allow behavior against another blocking handler, and the reusable policy API.

[License](../../LICENSE) · [source checkout](../../README.md)
