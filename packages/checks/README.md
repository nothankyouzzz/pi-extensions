# @nothankyouzzz/pi-checks

Run a named batch without creating a Goal. Install [Jobs](../jobs) too. Invoke the `verify` tool in a trusted TUI:

```json
{"checks":[{"name":"types","command":"pnpm check"},{"name":"tests","command":"pnpm test"}]}
```

A batch contains 1–8 distinct names. Each check has one command and optional timeout in seconds (1–1800). Checks run sequentially through Pi's real job_start and job_status calls, with the caller's permissions. They have separate exits; a later success never masks a failure. A blocked or unavailable nested tool interrupts the batch. Cancellation does not kill a started process: inspect /jobs. Use separate checks instead of a semicolon-separated shell pipeline.

Use `verify({})` or `/checks` to review the last batch. The last batch replaces the previous one, is kept in memory only, and is cleared by reload or branch changes. Job IDs and optional artifact IDs point to the output. A zero exit requires matching workspace fingerprints before and after the command. A changed input is stale; missing evidence is unavailable. See [workspace limits](../workspace). Inspection recomputes freshness without overwriting the execution record. If the original fingerprint returns, a previously passing check can pass again; a check whose own before/after stamps differed stays stale. A failed check includes a sanitized diagnostic from the last five output lines (at most 600 characters) when job output is readable. Later inspections recheck permission. An expired artifact is reported without a dead ID. External dependencies and ignored files are not covered.

Standalone results never substitute for human-approved `/goal check` evidence. Neither checks nor a passing result authorize a remote action.

See the [workspace guide](../../README.md) for installation and development.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
