# @nothankyouzzz/pi-artifacts

Optional, in-memory retention for selected large outputs:

- Agent-started [Jobs](../jobs) stream into the store **before** the ordinary log ring drops early lines. Manual /jobs commands, scheduled jobs and Goal runs stay local.
- The built-in Bash tool supplies its bounded structured output. Above 12,000 bytes the plugin adds a reference and shows a short tail. It preserves Bash's structured fields, marks partial captures and never reads a path from tool output.
- [Diff](../diff) can retain more of a requested Git patch than fits in a tool response. A partial Git patch is marked partial. No unrequested files are copied.

This does not capture user shell input, MCP responses, worker boards or arbitrary tool results.

- `/artifacts` lists IDs, job IDs, retained sizes and truncation in the trusted UI.
- `artifacts__read` returns a page by ID with a zero-based character offset and limit (default 4,000; maximum 12,000). Continue with `nextOffset`.
- `artifacts__search` finds case-sensitive literal matches, returning up to 20 offsets and short snippets. Use `nextOffset` to continue.

From Codemode use `tools.artifacts.read({id})` and `tools.artifacts.search({id, query})`. These tools require a trusted project and an active source tool (job_status, bash or change_summary). Permissions re-evaluates the source restrictions, including capability rules. The activity bus carries no log content.

Storage is RAM only: first 2 MiB per artifact, up to 8 MiB / 20 finished results, oldest evicted first. Running jobs can each buffer another 2 MiB. Small logs (up to 2,000 bytes and 120 lines) need no artifact. The capture is sanitized terminal text, **not** a byte-exact archive or a secret scrubber. `truncated` indicates a partial capture, not pagination. IDs can expire, including on reload, branch changes or shutdown. Job and verification views resolve references against the current store. They omit expired IDs and keep the original exit status. Returned data is normal model and session content.

See the [workspace guide](../../README.md) for installation and development.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
