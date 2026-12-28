# pi-extensions

Ten independently installable [Pi](https://pi.dev) extensions. Use the ones you need; none requires a second extension to start.

| Package | What you get |
| --- | --- |
| [pi-openai](packages/openai) | Keep your Pi login and model IDs. See Codex quota, choose a speed tier and use native compaction on supported routes. |
| [pi-clipboard-images](packages/clipboard-images) | Paste a screenshot as `[image #1]`. Remove the placeholder to leave the image out of the message. |
| [pi-session-cwd](packages/session-cwd) | Move or fork the full conversation into another working directory with `/cd`. |
| [pi-statusline](packages/statusline) | Preview a one- or two-line footer, arrange components and save the layout from `/statusline`. |
| [pi-metrics](packages/metrics) | Measure latency and throughput locally. Compare providers with `/metrics` or `/perf`. |
| [pi-ask-question](packages/ask-question) | Let the model collect single, multiple and free-text answers with `ask_question`. |
| [pi-btw](packages/btw) | Open a temporary side chat with `/btw`. Ask follow-ups and optionally bring a reply back to your draft. |
| [pi-context](packages/context) | Inspect remaining context, estimated category sizes, tool definitions and large inputs with `/context`. |
| [pi-subagent](packages/subagent) | Delegate to warm conversations, send follow-ups and inspect the tree with `/subagents`. |
| [pi-swarm](packages/swarm) | Run named workers on a shared board with channels, mentions and a live `/swarm` view. |

Libraries for extension authors (not Pi plugins):

- [pi-contracts](packages/contracts) defines how independent extensions exchange provider capabilities and footer slots.
- [pi-kit](packages/kit) supplies display helpers, scrollable reports, formatting and session usage calculations.
- [pi-workers](packages/workers) manages local Pi CLI processes, message routing and Git worktrees. Both delegation plugins use it; neither imports the other.

**Release status:** source checkout only. The `@nothankyouzzz` npm scope is provisional. No public npm installation is required.

## Try an extension

Tested with Pi 1.12.0, Node.js 24 and pnpm 12.16.1. From the repository root:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build

# Choose one, or combine -e flags in the same invocation.
pi -e ./packages/session-cwd
pi -e ./packages/clipboard-images
pi -e ./packages/openai
pi -e ./packages/statusline
pi -e ./packages/metrics
pi -e ./packages/ask-question
pi -e ./packages/btw
pi -e ./packages/context
pi -e ./packages/subagent
pi -e ./packages/swarm
```

For persistent installation, use `pi install ./packages/<directory>` (for example `pi install ./packages/session-cwd`), then run `/reload` in an existing session. Pi loads local packages from this checkout. Keep it in place while they are installed. Don't load two extensions that replace the same provider, editor or footer.

**Worker model:** [Set a shared default](packages/workers#default-model) in `workers.json` for both delegation plugins, independently of your main model.

**Before delegating:** `pi` must be on PATH. Only start workers in projects you trust. They use your system permissions and may make billable requests. A worktree separates edits, not permissions. Close active tasks before reloading or switching sessions. See each package's README for tools and limits.

**Before using native compaction:** Pi needs the OpenAI extension to replay encrypted checkpoints. If you plan to remove the extension, [convert those sessions to text first](packages/openai/COMPACTION.md).

## What leaves your machine?

- The OpenAI extension uses Pi's existing authentication. On supported OAuth routes it requests the account's model list during Pi's online catalog refresh. `/usage` reads previous responses and makes no extra quota request.
- A pasted image is attached when you send the message. Its contents go to the model provider you have selected. Merely typing a path does not attach a file.
- `/cd` transfers the full session tree locally. Only switch to a project whose extensions you trust with this history.
- The statusline reads Pi's session usage and UI statuses. It does not collect timing data. Metrics calculates timing locally. New measurements stay in memory unless you opt in to session recording with `/metrics persist on`.
- `/btw` sends the question, a snapshot of the active conversation and side follow-ups to the selected model. Use `/btw --fresh` to omit the parent conversation. Replies stay out of the parent history unless you insert and submit them yourself.
- Context inspection runs locally. Submitted questionnaire answers become tool results in the conversation, so don't include secrets.
- Delegation starts local Pi processes. Their prompts, selected history when forking, messages, tools and replies can go to the selected providers. A swarm board is public to its participants, **not** a private message service. Worker sessions can remain on disk. Check any retained worktree before deleting it.
- Shared libraries do not start services or register tools when imported.

## Development

```sh
pnpm check          # build shared libraries, then type-check source, fixtures and tests
pnpm test           # local fixtures and mocked model transports
pnpm run pack:all   # write the package archives to artifacts/
pnpm run smoke      # offline install, Pi loader checks and a real CLI worker round trip
pnpm run exercise   # run the worker round trip directly against the source checkout
```

The smoke check verifies workspace dependency ranges, license files and registration, then exercises the installed packages against an isolated Pi home and local scripted provider. No sign-in or live provider account is used. The worker integration test targets Linux, Git and Node 24. Packages are versioned independently with Changesets. For a user-visible change, run `pnpm changeset`.

## License

[MIT + No Capture (MITNC-1.1)](LICENSE) · `LicenseRef-MITNC-1.1` · **Source available, not OSI open source.**

Non-excluded parties may use, modify and distribute the work, including commercially, subject to the license. Exclusion is based on conduct, not a list of companies. Section 2 defines the training and access criteria, exceptions, independent users' use of AI services, and the conditions for reinstatement. Keep the copyright notice, identifier and full license when redistributing.

See the [full terms](LICENSE) and [upstream v1.1 text](https://github.com/the-shop/mitnc/blob/8dea197056e82416279401cd7223d6ff8ad0f198/LICENSE). Third-party dependencies retain their own licenses.
