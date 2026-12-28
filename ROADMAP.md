# Roadmap

[README](README.md) covers installation and commands. **Implemented** means working in the source checkout, not necessarily pushed to GitHub or published to npm.

## Implemented · Extension preferences

[Settings](packages/settings) discovers rows from loaded providers without changing core `/settings`. [Panel tests](packages/settings/test/hub.test.ts) cover search, confirmation and reset; [Context tests](packages/context/test/continuity.test.ts) distinguish runtime consent from persistent policy.

## Implemented · Phase 4 · Long sessions

| Feature | Observable behavior | Evidence |
| --- | --- | --- |
| TASKS-2 | An all-done batch disappears from the live list, including on legacy session replay. Inspect or reopen it without breaking dependencies. | [Task lifecycle](packages/tasks/test/extension.test.ts) |
| CONTEXT-2 | Ask for the current model budget, save a scoped checkpoint and receive threshold hints. Confirmed early compaction only runs at an idle boundary. | [Pressure and consent](packages/context/test/continuity.test.ts), [real Pi run](packages/context/test/session.test.ts) |
| HIST-2 | Page literal matches and jump directly to a long message's relevant passage. | [Search and point reads](packages/history/test/extension.test.ts) |
| SWARM-2 | Read one-line worker previews, then request the actual board entry by ID. | [Board tests](packages/swarm/test/board.test.ts), [worker waits](packages/swarm/test/swarm.test.ts) |

## Implemented · Phase 3 · Review and polish

| Priority | What changed | Evidence |
| --- | --- | --- |
| P0 · Session boundaries | Discard stale searches, attachment reads, note edits, selection handoffs and confirmations. Batch launch rollback no longer publishes a worker's early final result. | [Saved search](packages/history/test/search.test.ts), [image handoff](packages/clipboard-images/test/clipboard.test.ts), [worker batches](packages/subagent/test/team.test.ts) |
| P0 · Shared logic | Share service discovery without broadcasting command data. Project Activity events onto public fields at send and receive. History and Actions use one text, timestamp and clipping policy. | [Event contracts](packages/contracts/test/events.test.ts), [display helpers](packages/kit/test/kit.test.ts) |
| P0 · Safe restore | Bind restores to the captured file identity and contents. Refuse replacement files, changed mode during restore or cancelled confirmation. Keep successful backups; clean failed attempts. | [Chain and concurrent edit tests](packages/rewind/test/checkpoints.test.ts), [confirmation](packages/rewind/test/extension.test.ts) |
| P1 · Controls and errors | In list viewers use Esc to go back, q or Ctrl+C to exit. Search inputs and editors own typed text. Unexpected command failures can show recovery steps, expandable details and explicit copy. | [Task viewer](packages/tasks/test/panel.test.ts), [error dialog](packages/kit/test/errors.test.ts), [shortcut checks](scripts/smoke.mjs) |
| P1 · Load and render | Keep Kit imports compatible with the previous export map, build case-folded history text only on demand, cache wrapped error rows and style only visible task and patch rows. | [Measurement script](scripts/measure.mjs), [patch work bounds](packages/diff/test/panel.test.ts) |
| P2 · Richer previews | **p** previews question options; **t** in Codex `/usage` compares locally observed quota windows. In a Diff patch, **i** toggles file information and **[** / **]** navigate hunks. | [Questions](packages/ask-question/test/tool.test.ts), [quota readings](packages/openai/test/usage-trends.test.ts), [Diff](packages/diff/README.md) |

### Reload compatibility

**DOCTOR-1** · [Doctor](packages/doctor) compares extension registrations across TUI reloads without depending on Kit. `/doctor` and the read-only `pi_diagnostics` tool report what is registered versus active. [Pi session regression](packages/doctor/test/reload.test.ts) covers an extension failing to load, its missing command and tool, and recovery. No automatic changes to permissions or tools.

Pi can retain an earlier package export map in an existing process. The suite uses Kit’s existing `/extension` entry for reloadable UI helpers. This replaces the earlier narrow-import startup optimization: its loader timing comparison no longer applies. [Archive smoke tests](scripts/smoke.mjs) also load the current suite with the prior Kit export map. [Metrics](packages/metrics/README.md#storage-and-privacy) hands completed in-memory samples to the same session across reload without enabling session recording.

### Performance observations

For a repeatable comparison, build both checkouts with Node 24, then run `node --expose-gc scripts/measure.mjs` with the same script in each. Use a throwaway profile, warm the transpilation cache once and alternate runs. These are medians of five runs per version on the development WSL host (Node 24.15, Pi 1.12). They are not end-to-end startup or whole-process memory claims.

| Workload | Before | After |
| --- | ---: | ---: |
| Retained heap added by a 1,000-message synthetic history index before a query | 8.70 MiB | 0.10 MiB |
| Index build / first case-insensitive query | 16.32 / 0.23 ms | 10.72 / 5.84 ms |
| 100 scroll frames of the expanded error view | 49.0 ms | 5.8 ms |

Case folding now happens on the first search rather than on every open, stats or read-by-id operation. Searching all messages can still allocate the folded strings. The session browser still uses Pi's full metadata listing; a very large archive can take time to open.

## Deferred after feasibility review

- **Persistent split-pane Diff** — Pi 1.12 has no public hook to reserve transcript columns. [Diff](packages/diff/README.md#wide-split-and-persistent-layout) offers a split *inside* the existing overlay, with stacked details in narrow terminals. Revisit a permanent pane if Pi provides column layout.
- **Broader rewind** — shell, worker and concurrent human writes cannot reliably be attributed from before/after snapshots. No bulk restore or automatic deletion of new files. [Rewind](packages/rewind/README.md) documents the limits and the read-only alternative to investigate first.

## Implemented · Phase 2

### P0 · Complete the feedback loop

- **NOTIFY-1** · [Windows / WSL alerts](packages/activity#windows--wsl-desktop-notifications) register Pi's name and icon for the current Windows user. Use `/activity desktop on` for the profile or `--activity-desktop` for one launch. [Tests](packages/activity/test/desktop.test.ts) cover focus, privacy, deduplication, settings and lifecycle. Real Pi 1.12 in WSL: a foreground job was suppressed, an unfocused failure triggered one Windows send, and clicking a live test banner returned focus to WezTerm. Native Windows Node and other terminal families are not independently verified.

- **MON-1** · [Job watches](packages/jobs#one-shot-watches) deliver a completion, failure or literal output match once. Local by default; only the user can approve one idle wake. [Regression tests](packages/jobs/test/watch.test.ts) exercise repeated output, cancellation, stale confirmations and wake gating.
- **GOAL-1** · [Workspace checks](packages/goal#workspace-checks) tie a confirmed command, directory and exit status to a Git revision and workspace fingerprint. [Integration tests](packages/goal/test/checks.test.ts) exercise the real Jobs → Goal path, including a passing process with changed inputs.

- **HIST-1** · [Project search](packages/history/SEARCH.md) uses `/recall` to open a cited message without switching sessions. Other projects require confirmation; model access is separately opt-in. [Search tests](packages/history/test/search.test.ts) cover private blocks, project boundaries, citation lookup and limits.

**Example acceptance test:** start a check, continue editing, then let the old check pass. Activity should show that it passed **for the earlier state**. Goal should still require a fresh check for the current changes. No model request should be made just to poll the process.

- **VERIFY-1** · [Independent verification](packages/workflows/skills/verify/SKILL.md) with an explicitly requested read-only verifier. The coordinator runs checks requiring a shell. [Real Pi exercise](scripts/exercise.mjs) uses a local scripted model to inspect the same fixture before and after repair without granting write access.

### P1 · Make daily work easier

| ID | User-visible behavior | Evidence |
| --- | --- | --- |
| RECAP-1 | Opt into a count-only resume/idle notice; `/recap` shows the objective, visible results and reported open decisions. | [Lifecycle tests](packages/history/test/recap-lifecycle.test.ts) |
| ACTIONS-1 | Press **s** in a History preview or open Diff patch to quote, copy or prefill BTW for selected lines. No automatic send. | [Selection tests](packages/actions/test/actions.test.ts) |
| CONTEXT-1 | `/context heaviest` opens the original visible message by entry id, or explains why it cannot. | [Source mapping](packages/context/test/source.test.ts) |
| IMAGES-1 | **Alt+I** previews staged clipboard images or shows a text fallback. Delete removes only the chosen attachment. | [Review tests](packages/clipboard-images/test/review.test.ts) |
| ERRORS-1 | Metrics, Insights and Git inspection failures have recovery steps and expandable, copyable details with best-effort redaction. | [Dialog tests](packages/kit/test/errors.test.ts) |
| SESSIONS-1 | Pinned, archived and locally named sessions survive restarts. Session JSONL is never rewritten by these actions. | [Sidecar tests](packages/history/test/sessions-prefs.test.ts) |
| WORKERS-1 | Tab and Shift+Tab switch worker previews while preserving unsent drafts and scroll per recipient. | [Preview tests](packages/workers/test/preview.test.ts) |

### P2 · Controls and automation

| ID | User-visible behavior | Evidence |
| --- | --- | --- |
| MEMORY-1 | Review, correct, scope and delete local notes and proposals before explicitly appending a note to a draft. | [Review flow](packages/memory/test/extension.test.ts) |
| PERMISSIONS-1 | Exact tool allow/ask/deny rules at session or trusted project scope. Not a sandbox. | [Policy tests](packages/permissions/test/extension.test.ts) |
| LOOP-1 | `/loop` schedules a finite batch of Jobs with explicit approval, zero automatic model calls, deadlines, cancellation and permission rechecks. | [Scheduler tests](packages/jobs/test/loop.test.ts) |
| INSIGHTS-1 | `/insights` shows local latency, usage and failures. Saved project metrics require explicit selection. | [Report tests](packages/metrics/test/insights.test.ts) |
| REVIEW-1 | [Review by risk](packages/workflows/skills/review-change/SKILL.md) defaults to a solo pass; five read-only profiles are available for explicit delegation. | [Role tests](packages/subagent/test/reviewers.test.ts) |

## Implemented · Phase 1

The original source baseline through `e02590b` included ten extensions. The expanded checkout contains **23 extensions, 3 shared libraries and 1 skills-only package**. The following are working capabilities, not promises of full parity with another client.

| Workflow | What works today |
| --- | --- |
| Recall and handoff | `/history` searches and bookmarks visible branch messages, including before compaction. `context_search`, `context_read` and `context_stats` serve the agent. Selected `context_ids` let workers receive excerpts instead of a full fork. `/recap` can offer opt-in idle/resume notices. `/sessions` keeps pins, names and archive state in a local sidecar. |
| Coordinate work | [Tasks](packages/tasks) keeps branch-local dependencies and owners. [Swarm](packages/swarm) workers can claim explicitly shared tasks. Killing all workers keeps the board; closing the team clears it and custom channels. |
| Inspect execution | `/jobs` and `monitor_*` share local process state. `/activity` and `activity_list` expose current work without starting another model turn by default. |
| Review and recover | [Diff](packages/diff) shows working, staged and branch changes. [Rewind](packages/rewind) adds opt-in, in-memory edit/write checkpoints. Restore one unchanged existing file after confirmation and backup. |
| Plan and verify | [Plan](packages/plan) restricts model tools until approval. Goal tracks progress, evidence and blockers. [Workflows](packages/workflows) ships `verify`, `review-change` and `simplify`; Swarm ships [batch](packages/swarm/skills/batch/SKILL.md). |
| Keep your place | [Drafts](packages/drafts), [BTW](packages/btw) hide/resume, [directory bookmarks](packages/session-cwd), [named footer layouts](packages/statusline) and [model reliability comparisons](packages/metrics) are available locally. |

## Out of scope

Cloud-hosted agents, a remote-control service and a requirement to install the whole suite. A goal, a timer or an approved plan never substitutes for authorization to publish or deploy.

## Keeping this current

Keep IDs stable. Move an item to **In progress** when implementation starts. Move it to **Implemented** only after exercising the user-visible behavior and recording evidence in a test, PR or package README. If only part works, name the remaining gap instead of checking off the entire item.
