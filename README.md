# pi-extensions

Install just the [Pi](https://pi.dev) extensions you need. Start with [a local checkout](#try-an-extension), browse the catalog by task, or see the [roadmap](ROADMAP.md) for what works and what is deliberately deferred.

**Distribution:** install from a source checkout. The `@nothankyouzzz` npm scope is provisional. You do not need published copies of these packages.

## Extension catalog

### Find context and keep your place

| Package | What you get |
| --- | --- |
| [pi-history](packages/history) | Quote branch messages with `/history`, search saved sessions with `/recall`, catch up with `/recap`, or organize `/sessions`. |
| [pi-context](packages/context) | Inspect token usage with `/context` and confirm a one-time compaction request with optional focus. |
| [pi-memory](packages/memory) | Review project or global notes in `/memory`. Insert only the notes you choose. |
| [pi-session-cwd](packages/session-cwd) | Move or fork the full conversation into another working directory with `/cd`. |
| [pi-drafts](packages/drafts) | Stash text with Alt+S and inspect or restore it in `/drafts`. |
| [pi-clipboard-images](packages/clipboard-images) | Paste a screenshot as `[image #1]`. Press Alt+I to inspect or remove pending images. |
| [pi-actions](packages/actions) | Select lines with Alt+X or from a History/Diff preview. Copy, quote or prefill BTW. |
| [pi-btw](packages/btw) | Open a temporary side chat with `/btw`. Ask follow-ups and optionally bring a reply back to your draft. |

### Plan, delegate and monitor

| Package | What you get |
| --- | --- |
| [pi-ask-question](packages/ask-question) | Let the model collect single, multiple and free-text answers with `ask_question`. Press **p** to preview a long option. |
| [pi-plan](packages/plan) | Review a plan before leaving read-only mode with `/plan`. |
| [pi-goal](packages/goal) | Track evidence for a goal and optionally approve bounded follow-ups. |
| [pi-tasks](packages/tasks) | Track dependencies, owners and worker claims. Finished batches move to `/tasks archived`. |
| [pi-subagent](packages/subagent) | Delegate to warm conversations, send follow-ups and inspect the tree with `/subagents`. |
| [pi-swarm](packages/swarm) | Get short worker updates and fetch the retained report by board ID. Inspect the team in `/swarm`. |
| [pi-checks](packages/checks) | Run named verification batches with `verify` and inspect their freshness with `/checks`. |
| [pi-artifacts](packages/artifacts) | Page or search bounded job, Bash and Git patch output kept in memory. |
| [pi-jobs](packages/jobs) | Start, monitor and stop bounded local background commands with `/jobs`, or schedule a finite batch with `/loop`. |
| [pi-activity](packages/activity) | Monitor work in one live `/activity` panel, inspect an item or notice when it needs attention. |

### Review changes and control tools

| Package | What you get |
| --- | --- |
| [pi-workspace-tools](packages/workspace-tools) | Read and edit groups of versioned text files with preflight and optional previews. |
| [pi-diff](packages/diff) | Inspect Git changes with `/diff` and ask about a selected patch. |
| [pi-rewind](packages/rewind) | Opt into in-memory checkpoints and restore individual text edits with confirmation. |
| [pi-permissions](packages/permissions) | Apply scoped tool filters with `/permissions`. These rules are not OS isolation. |

### Providers, status and diagnostics

| Package | What you get |
| --- | --- |
| [pi-openai](packages/openai) | Keep your Pi login and model IDs. See Codex quota, choose a speed tier and use native compaction on supported routes. |
| [pi-settings](packages/settings) | Search extension preferences with `/prefs`, choose a category, change a setting or reset one value. Pi’s `/settings` remains separate. |
| [pi-statusline](packages/statusline) | Preview a one- or two-line footer, arrange components and save the layout from `/statusline`. |
| [pi-metrics](packages/metrics) | Measure latency and throughput locally. Use `/metrics` or `/perf` for comparisons and `/insights` for usage, latency and failures. |
| [pi-doctor](packages/doctor) | Warn about missing registrations after `/reload`. Use `/doctor` to distinguish a missing tool from an inactive one. |

### Skills and shared libraries

Skills-only package: [pi-workflows](packages/workflows) adds verification, risk-based review and refactoring guidance without any extension code.

Libraries for extension authors (not Pi plugins):

- [pi-contracts](packages/contracts) defines how independent extensions exchange provider capabilities and footer slots.
- [pi-kit](packages/kit) supplies display helpers, scrollable reports, formatting and session usage calculations.
- [pi-workspace](packages/workspace) supplies checked text files, batch edits and verification fingerprints.
- [pi-workers](packages/workers) manages local Pi CLI processes, message routing and Git worktrees. Both delegation plugins use it; neither imports the other.

## Try an extension

Tested with Pi 1.12.0, Node.js 24 and pnpm 12.16.1. From the repository root:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build

# One extension, or several in one session:
pi -e ./packages/history
pi -e ./packages/activity -e ./packages/jobs -e ./packages/doctor
```

Each package link above points to its directory. For example, [pi-ask-question](packages/ask-question) uses `./packages/ask-question`.

For persistent installation, use `pi install ./packages/<directory>` (for example `pi install ./packages/session-cwd`), then run `/reload` in an existing session. Pi loads local packages from this checkout. Keep it in place while they are installed. Don't load two extensions that replace the same provider, editor or footer.

**Script tools:** With Codemode active, secondary tools stay selected but their direct declarations are hidden. Use `await api("workers", "workspace", "artifacts")` or look up a tool by its original name. Without Codemode the same tools are available directly. This presentation change never grants access to a deselected tool. See [the harness guide](HARNESS.md).

**Preferences:** `/prefs context`, `/prefs workers`, `/prefs notifications`, `/prefs ui` and `/prefs shortcuts` list settings provided by installed packages. Type to filter, Enter to edit, Ctrl+R to restore one default. Temporary tool grants and one-shot approvals are not profile defaults.

**Shortcuts:** Open `/prefs shortcuts` to search by key or action, rebind extension shortcuts and check conflicts. Pi’s `/hotkeys` remains available. In a BTW window, **Alt+M** hides the conversation and draft; `/btw` resumes them. Esc discards an idle chat.

**Worker model:** [Set a shared default](packages/workers#default-model) in `workers.json` for both delegation plugins, independently of your main model.

**Before delegating:** `pi` must be on PATH. Only start workers in projects you trust. They use your system permissions and may make billable requests. A worktree separates edits, not permissions. Close active tasks before reloading or switching sessions. See each package's README for tools and limits.

**Before using native compaction:** Pi needs the OpenAI extension to replay encrypted checkpoints. If you plan to remove the extension, [convert those sessions to text first](packages/openai/COMPACTION.md).

**After an upgrade:** `Reloaded` does not mean every extension loaded. [Doctor](packages/doctor) warns when registrations disappear. Run `/doctor /history context_search /metrics` for a quick check and see **[Extension issues]** for loader errors. Doctor does not change tool settings. [Metrics](packages/metrics) keeps completed in-memory samples across a same-session reload; a restart loses unsaved measurements.

## Workflows

- **Recall without retyping:** `/history <phrase>` searches the active branch. Use Alt+I for a quote or Alt+A to prefill a question in BTW. The model can use `context_search`, `context_read` and `context_stats`. Only explicitly selected `context_ids` go to a new worker when using selective handoff instead of a fork.
- **Coordinate a checklist:** `/tasks add Test reload` creates a pending task; the model edits a batch with `task_write` and sees its current plan with `task_list`. `share_tasks` on a Swarm launch grants access only to the selected tasks by name. `/activity` shows their progress alongside workers, jobs and the current run.
- **Review a change:** `/diff` reads the Git working tree. Press `?` on a patch to draft a side question. To track individual edits, run `/rewind on` **before** editing, then `/diff last`, `/diff request` or `/diff session`. Bash changes are not checkpoints.
- **Compact on request:** `context_compact` asks for confirmation and waits for idle. Omit `focus` to keep native Codex compaction available. A focus requests a text summary like `/compact <message>`. Pi's own automatic compaction is unchanged.
- **Follow a source:** select a visible message in `/context heaviest` and press Enter. Press **s** in that preview or an open `/diff` patch for line actions when pi-actions is installed.
- **Recall without extra model calls:** `/recall <text>` checks this project's saved sessions. `--all` requires confirmation. Agent search requires `--history-search-agent` or confirmation in `/prefs history`. Enable resume hints with `--recap-on-return` or private Windows/WSL alerts with `/activity desktop on` (`--activity-desktop` for one launch).
- **Run a bounded check:** `/loop every 30s 3 pnpm test` asks before scheduling at most three local jobs. `/loop cancel` prevents new runs, not an already running job. No model is scheduled. Commands may still incur external costs.
- **Verify the right checkout:** after setting a goal, use `/goal check pnpm test` to approve a run. `/goal status` rechecks its workspace fingerprint. For a one-time notice on a running job, use `/jobs watch j1 failure`.
- **Keep control:** `/plan` limits model tools for planning. `/goal` tracks evidence without starting a request; `--continue` requires confirmation for up to two extra continuations. Neither is an OS sandbox or permission to deploy.
- **Optional skills:** install [pi-workflows](packages/workflows) with `pi install ./packages/workflows` for `/skill:verify`, `/skill:review-change` and `/skill:simplify`. [pi-swarm](packages/swarm) includes [`/skill:batch`](packages/swarm/skills/batch/SKILL.md) for explicitly requested parallel work. Remove any older direct reference to the repository's top-level `skills/` path.

### Reading and navigating

- Press **p** on a question option for its full label and description. Esc returns without changing the answer. In `/usage`, **t** appears for supported local Codex readings; unknown or changed windows are not treated as usage.
- In an open `/diff` patch use **i** for file details, **[** / **]** for previous/next hunk. A wide overlay can show both columns; narrow terminals stack them.
- Use Esc to return from a preview, or **q** / Ctrl+C to quit a list viewer. Text fields keep their editing keys. In a failure dialog, Enter toggles details, **c** explicitly copies them. Inspect before sharing: redaction is best effort.

## What leaves your machine?

- The OpenAI extension uses Pi's existing authentication. On supported OAuth routes it requests the account's model list during Pi's online catalog refresh. `/usage` reads previous responses and makes no extra quota request.
- A pasted image is attached when you send the message. Its contents go to the model provider you have selected. Merely typing a path does not attach a file.
- `/cd` transfers the full session tree locally. Only switch to a project whose extensions you trust with this history.
- The statusline reads Pi's session usage and UI statuses. It does not collect timing data. Metrics calculates timing locally. New measurements stay in memory unless you opt in to session recording with `/metrics persist on`.
- `/btw` sends the question, a snapshot of the active conversation and side follow-ups to the selected model. Use `/btw --fresh` to omit the parent conversation. Replies stay out of the parent history unless you insert and submit them yourself.
- Context inspection runs locally. Submitted questionnaire answers become tool results in the conversation, so don't include secrets.
- Delegation starts local Pi processes. Their prompts, selected history when forking, messages, tools and replies can go to the selected providers. A swarm board is public to its participants, **not** a private message service. Worker sessions can remain on disk. Check any retained worktree before deleting it.
- The history tools can return visible user/assistant text from this branch, including before compaction. Tool results, selected excerpts, task data and requested patches or logs can enter model context and normal session storage. The human-only session browser previews other sessions on request. Draft stashes and the Rewind book are not saved as session entries. Explicit patch requests can put excerpts into model context and session history; an explicit file restore or export writes a private temporary copy.
- Background starts and stops require a trusted project and interactive TUI. Agent calls use normal tool permissions without an extra Jobs prompt. Use `shell.execute` for both `bash` and `job_start`; `job_stop` remains separate. They run with your account's permissions, including its network access. Agent jobs return bounded output during work or on the next prompt; completion does not wake an idle session. An explicitly confirmed `/jobs watch --wake` can trigger one model run when idle; the notice excludes commands and logs, but normal conversation context still applies. Reloading, leaving the branch or quitting stops running jobs and clears in-memory state, including hidden side chats and stashed drafts.
- Memory notes and proposals stay in the local agent directory until deleted. The optional `memory_propose` tool queues a suggestion for review, not automatic recall. A note you insert and submit becomes ordinary prompt text.
- Permissions filter tool calls, not arbitrary processes. Project rules live in `.pi/permissions.json` in a trusted project; do not put secrets in explanations.
- Desktop alerts are opt-in. The [Activity extension](packages/activity#windows--wsl-desktop-notifications) registers a per-user Windows identity and icon, and uses fixed messages rather than command or chat contents. Doctor reports registration metadata; agent-requested diagnostics become tool results.
- Shared libraries do not start services or register tools when imported.

## Development

See [AGENTS.md](AGENTS.md) for reload-safe development and how to choose between `/reload` and a restart.

```sh
pnpm check          # build shared libraries, then type-check source, fixtures and tests
pnpm test           # local fixtures and mocked model transports
pnpm run pack:all   # write the package archives to artifacts/
pnpm run smoke      # offline install, Pi loader checks and a real CLI worker round trip
pnpm run exercise   # run the worker round trip directly against the source checkout
node --expose-gc scripts/measure.mjs  # isolated loader, history heap and TUI workloads
```

The smoke check verifies the packed guides, license, runtime assets and dependency ranges, then loads each Pi package with only its declared dependencies. It also checks the combined install and the previous Kit export map, and exercises the real CLI against an isolated Pi home and a local scripted provider. No sign-in or live provider account is used. The worker integration test targets Linux, Git and Node 24. Packages are versioned independently with Changesets. For a user-visible change, run `pnpm changeset`.

## License

[MIT + No Capture (MITNC-1.1)](LICENSE) · `LicenseRef-MITNC-1.1` · **Source available, not OSI open source.**

Non-excluded parties may use, modify and distribute the work, including commercially, subject to the license. Exclusion is based on conduct, not a list of companies. Section 2 defines the training and access criteria, exceptions, independent users' use of AI services, and the conditions for reinstatement. Keep the copyright notice, identifier and full license when redistributing.

See the [full terms](LICENSE) and [upstream v1.1 text](https://github.com/the-shop/mitnc/blob/8dea197056e82416279401cd7223d6ff8ad0f198/LICENSE). Third-party dependencies retain their own licenses.
