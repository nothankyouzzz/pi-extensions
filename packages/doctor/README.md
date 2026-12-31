# @nothankyouzzz/pi-doctor

Find out what disappeared after a Pi reload. Doctor uses Pi's public APIs and host-provided TypeBox. It has **no dependency on any other package in this suite**, including Kit and Activity.

From the repository root, install with `pi install ./packages/doctor` and run `/reload` when idle. Install it **before** the upgrade you want to observe. It cannot reconstruct an earlier registry.

## Check the live session

- `/doctor` — active and registered tool counts, slash-entry count and recent reload changes.
- `/doctor /history context_search /metrics` — check a command, a tool and another command. A registered but inactive tool is different from one that is missing.
- `/doctor /skill:verify` — check an invokable skill. Pi's built-in slash commands are not part of this listing.
- `pi_diagnostics` — the same read-only report for the agent, with an optional `names` array. Use up to 12 simple identifiers. No arguments, source paths, session content or provider data are included. Like any tool result the report can be sent to the model when invoked.

## Automatic alerts

Only in the main TUI, Doctor compares extension commands and direct or model-only extension tools before shutdown for `/reload` and after all `session_start` handlers finish. It ignores tool selection changes, built-ins, SDK tools, unrelated namespaces, MCP and indirect tools, prompts and skills. Missing registrations trigger **one local warning**, not a desktop alert, model request, log file or automatic repair. Repeated reloads don't repeat the same warning. Up to 64 previously missing names are retained for follow-up until seen again in that session. Lists are abbreviated; query exact names for current status.

Removal or renaming can be intentional. If not, check Pi's **[Extension issues]** section. Fix the reported problem before retrying. When dependencies or exports changed, restart Pi if needed; `pi -c` continues the latest session for the current directory. Finish jobs and save unsent worker drafts first.

This is a registration check, not an error interceptor. It cannot catch a handler that loads but malfunctions, a plugin that was absent before the comparison, or a failure of Doctor itself. It does not inspect request payloads or alter tool availability.

[License](../../LICENSE) · source available, not OSI open source.
