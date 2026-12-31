# @nothankyouzzz/pi-goal

Track one user goal in memory, require evidence before completion, and optionally allow a strictly bounded auto-follow-up. Goal makes no side model requests and never runs a check without explicit approval.

Standalone [Checks](../checks) use the same fingerprint rules but do not grant approval or count as evidence for this goal.

## Commands

- `/goal <condition>` — set a manual goal. The next prompt receives silent system-prompt guidance; no turn starts on its own.
- `/goal --continue <condition>` — ask to enable auto-follow-up. Requires an explicit user confirmation dialog and may be billable. Nothing starts until the next user prompt; that first prompt starts the goal, and Pi can then request at most two follow-up turns.
- `/goal check <command>` — attach a local workspace check using [pi-jobs](../jobs). The command is shown for approval.
- `/goal status` (or `/goal`) — show the goal, evidence, verification step, blockers and auto state.
- `/goal clear` — remove the goal and its status/activity entry.

## Workspace checks

```text
/goal Test the current changes
/goal check pnpm test
/goal status
```

Checks require a trusted project in an interactive Pi session and a Git checkout with a commit. After you confirm, Jobs runs the exact command in the session directory. The goal retains its ID, command, directory, exit status, revision and a local fingerprint. Open `/jobs <id>` to inspect logs or stop the command. No check result wakes the model by itself.

An exit code of zero is not enough. The fingerprint must still match at completion, at `/goal status`, and when accepting a `done` report. The Activity panel distinguishes a finished job from an earlier workspace that needs rechecking. A stale, unavailable, failed, stopped, pending or timed-out check blocks completion. Only a pending approval or running check blocks idle compaction. Status reads project the original evidence onto the current fingerprint: a temporary mismatch does not erase the approved result or an earlier done report. If the command itself changed the inputs, the check stays stale. Repeat the same command to replace its result. A different passing command cannot erase a failed one. Up to eight distinct checks can be required; run them one at a time. Only an approved check start disables automatic follow-ups for this goal; declining or cancelling its confirmation leaves the goal and auto state unchanged.

The fingerprint covers HEAD, index entries, and the names, metadata and contents of tracked and non-ignored untracked files **under the working directory**. It is not a continuous filesystem monitor or a sandbox. Ignored build output, outside directories, environment and external services are not covered. Regular files only; checks fail closed on unsupported inputs or excessive scope (10,000 files, 64 MiB total, bounded Git output). Keep secrets out of commands.

Without a required check, completion is **reported only**, not machine-verified. A passing command is evidence about that command, not proof of the whole goal. The model still needs to state what the user should verify. Clearing or replacing a goal detaches its evidence, not the underlying job.

## Tool

`goal_report` accepts:

- `progress` — adds at least one new concrete `evidence` item.
- `done` — requires non-empty `evidence` and a `verification` text describing the human verification step still needed.
- `blocked` — requires a `reason`; records an explicit blocked result.
- `needs_confirmation` — requires a `reason`; pauses for user confirmation.

The whole extension is skipped in worker sessions (`isWorker()`).

## Auto-follow-up bounds

Auto mode is never enabled by default. It uses `agent_before_settle` only, never a timer or background process, and never sends a turn from the command itself. After explicit approval, the first user prompt starts the goal and consumes that allowance; any later user input (redirect) stops auto mode. It also stops on abort, error, no new evidence since the previous follow-up, the 2-follow-up limit, closed/blocked/waiting reports, branch/tree changes or session changes. Branch/tree changes clear manual goals too, so guidance is not injected into other branches. The confirmation states that follow-up turns can be billable; aborting it or changing the session/branch while it is open discards it without enabling a goal. Guidance never grants permissions and never tells the model to push, publish or delegate automatically; confirmation points stop the loop.

Activity entries use source `goal`, ids `current` and `checks` and only static labels/details (no raw goal text or evidence). The optional statusline component `goal` shows short labels such as `goal`, `goal 1/2`, `goal wait`, `goal done` and `goal blocked`.

## Limits

State is memory-only for the current session: reloading, switching sessions or navigating the tree can drop it, and it is not restored from session entries. In non-interactive modes without UI, `/goal --continue` is refused rather than enabling unconfirmed automation. `done` reports a human verification step; it does not verify on the user's behalf.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
