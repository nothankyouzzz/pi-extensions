---
name: batch
description: Run a multi-part task across Swarm workers with disjoint scopes, public briefs and one integrator. Use when the user explicitly asks to batch, parallelize or delegate work to Swarm.
---

# Batch with Swarm

`/swarm` opens the interactive dashboard. `/skill:batch` loads this workflow. Neither is a substitute for confirming the user's scope.

Delegate only when the user has asked for it. Swarm workers are real local Pi sessions: their prompts, any forked history and their replies can go to the selected provider and incur charges. Never start workers, follow-ups or extra model runs just because a task looks large or this skill is loaded.

## Decide before starting

- Confirm the user authorized delegation and its scope. If they did not, do the work directly or ask once, briefly, whether to spend on workers. Do not quietly delegate billable work.
- Use workers only for genuinely independent parts. Small tasks, tightly coupled edits or work that needs shared context usually finish faster in one session.
- Check which tools are active. Swarm uses `swarm`, `swarm_wait`, `post_message` and `read_board`; if they are absent, do not invent them or install anything. Say the tools are unavailable and do the task directly (or use an already-authorized alternative such as Subagent only if the user agreed to it).
- By default workers start without your conversation. For a small handoff, prefer `context_ids` to quote selected visible messages rather than `fork`. Use `share_tasks` only for exact checklist names the worker needs; `tasks` supplies per-worker assignment text, not access to the checklist.
- Treat the board as public. Never post secrets, credentials, private user data or unredacted history. `fork: true` copies saved conversation history to another model, so use it only when the worker needs that context and the user accepts the exposure.

## Split without overlap

Write a small scope table before launching: worker name, outcome, files or directories it may write, read-only inputs, allowed actions and when to stop. Everyone can read shared inputs, but at most one writer owns a file or directory at a time. If scopes cannot be made disjoint, keep those edits with the integrator.

Choose `workspace` deliberately:

- `inherit` shares the current directory. Use it for read-only work or disjoint file scopes.
- `share` or `branch` create Git worktrees. They require Git, do not copy untracked files, are not sandboxes and are not merged automatically. Use them when separate checkouts make integration safer.

The integrator is the coordinator (or one named worker), not every worker. Workers deliver focused changes or findings with evidence. One owner performs cross-cutting edits, resolves disagreements, runs the final checks and decides what lands. Do not let workers commit, push, deploy, contact remote services or change user settings unless the user explicitly approved that action in the current request. Inspect retained worktree changes before cleanup.

## Run the batch

1. Create a focused channel or use `general` before assigning it, with a short topic. Put only public context on the board.
2. Add workers with `swarm` `add` and explicit `tasks` rather than relying on automatic sharding when the split is not mechanical. Put the brief, write scope, read-only boundaries and required report in each task.
3. Give each worker enough context to start without guessing, including the paths or commands needed to verify its part. Ask for concise evidence, not long transcripts.
4. Use `swarm_wait` for `all` or `any` with a bounded timeout instead of polling or sleeping. A timeout does not stop workers; inspect with `status` and use `kill` if they are stuck. Address a worker with `@name` or `targets` only when you need a reply.
5. Integrate once reports arrive: read the board, inspect the actual diffs and files rather than only the claims, reconcile changes in the main workspace, then run focused checks. Ask the owning worker for a fix only while the scope remains disjoint; otherwise fix it yourself as integrator.
6. Collect the results you need and check retained worktrees. Use `kill` with `all: true` to stop workers but keep the board and channels. Use `close` to end the team and discard that public state. Its optional summary is returned to the caller, not posted. Report what you verified and what remains.
