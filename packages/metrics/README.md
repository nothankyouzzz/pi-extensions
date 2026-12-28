# @nothankyouzzz/pi-metrics

Measure request latency and output speed in Pi’s interactive TUI. Collection is **on** by default and new samples stay **in memory**. The extension publishes `ttft` and `tps` through Pi’s status API without replacing the footer. It works with Pi’s native footer or [pi-statusline](../statusline/README.md).

From the [built workspace](../../README.md), run `pi install ./packages/metrics`, then `/reload`. Tested with Pi 1.12.0 and Node 24. No extra model requests, network calls or model tools.

## Commands

| Command | Effect |
| --- | --- |
| `/metrics` or `/perf` | Open the current branch’s dashboard, even when collection is off. |
| `/metrics on`, `off`, `toggle` | Start or stop collection, not the footer. Off cancels the active measurement and pending write, stops the timer and clears both statuses. |
| `/metrics clear` | Reset the in-memory view, estimates and in-flight measurement. Never delete saved entries. |
| `/metrics persist on`, `persist off` | Opt into or out of recording future samples in the Pi session. No backfill. |
| `/insights` | Open the local usage, latency and failure report for the active branch. |
| `/insights saved` | Opt in to a read-only, bounded report over recorded metrics in recent saved sessions for this project. |

`/perf` accepts the same arguments. In the dashboard, use **↑/↓**, **k/j** or the wheel to scroll, **PgUp/PgDn** to page, **Home/End** to jump, **r** to toggle the reliability comparison, **d** for input tokens, cache reads/writes and USD cost, **c** to clear the view, and **q**, **Esc** or **Enter** to close. View toggles and scrolling are temporary and never change settings or saved entries.

## Reading the numbers

The top section shows the latest request. When there is room, two miniature charts show up to 24 samples for the **same provider and model**, oldest to newest. Each chart scales from zero to its own maximum. A dot marks a missing measurement or failed request. The comparison bars below use the fastest median decode rate as their reference.

The request table shows newest entries first. Column headings stay visible when you scroll. On narrower terminals use **d** for the full model ID, headers, TTFA, end-to-end rate and reasoning counts.

- Time starts just before the provider request, or at turn start if that hook is unavailable. **Headers** is the last observed HTTP response time, including any retries. Not all transports expose it.
- **TTFT** ends at the first nonempty thinking, text or tool-call delta, or tool-call start. **TTFA** excludes thinking. **Total** ends at the assistant message, before tool execution.
- **Decode TPS** divides output tokens by time after TTFT (total time if TTFT is unavailable). **E2E TPS** uses total time. The status uses E2E for decode spans under 80 ms. Parenthesized output counts are reasoning tokens already included in output.
- During prefill the status shows elapsed time. After the first token, `~` marks an estimate: first a count, then average decode speed and, after 800 ms, the recent speed in parentheses (up to two seconds). Text, reasoning and tool deltas are weighted by character type and calibrated against reported output per provider/model. Reported token counts replace estimates when available.
- The dashboard shows up to 200 turns, newest first. Summaries group by **provider and model**, excluding HTTP 4xx/5xx and assistant errors. TTFT and E2E are medians, decode is median/mean, and output is a sum. Unavailable timings and rates show a dash.

Press **r** to replace the per-model summary with a reliability and latency comparison. Each row keeps the provider/model pair separate and states its sample size (all recorded requests), failed/total, error rate, and TTFT and total-latency **P50 / P95** values. Latency percentiles use successful requests only, so a model whose requests all failed still shows its sample size and 100% error rate with `-/-` latencies. Toggling back restores the default view.

## Insights

`/insights` is a user-only, local report over recorded request history. It never registers a model tool, sends a network request, asks a model to summarize, or uploads a transcript. The default scope is the active branch through the same History state, so it follows `/tree`, respects `/metrics clear` and is limited to the 200 retained turns. Empty reports point to `/metrics persist on` for future recording; they never enable persistence or read other sessions implicitly.

`/insights saved` is the explicit opt-in for other sessions. It reads up to 16 KiB per session header, checks project identity, then scans only the last 2 MiB of each of the 12 most recently modified matching files for `model-metrics-turn` entries. Only those metric entries are extracted and shown; prompts, responses, tool payloads, other extensions' entries and other projects never appear. Copied entries from forks are deduplicated, and the sample is capped at 1000 turns; the footer shows the session count and any cap. The scan is read-only: it changes no session, saves no settings and makes no model call.

The report shows:

- **Usage** — total/ok/failed request counts, output and included reasoning tokens, average output per successful request, input with cache read/write and cache hit rate, reported USD cost, and the number of estimated outputs. Per-model latency and throughput remain in `/perf` and its reliability view.
- **Latency distribution** — successful requests only, with **P50 / P90 / P95** and sample count (`n/N ok`) for TTFT and total latency, plus occupied latency buckets. Missing timings show `unavailable` instead of zeros; failures are called out as excluded.
- **Failure patterns** — failures grouped by HTTP status class (`rate limit`, `auth`, `client`, `server`) or provider error without a status, with each cause's share of failures and the affected provider/model pairs. A clean history says so explicitly.

The report is a scrollable snapshot with wrapped narrow layouts. Like the dashboard, it reads stored metadata only and never displays raw provider errors or saved labels without stripping terminal control sequences.

## Live display

During a request, a single clock updates the live estimates every 33 ms by default. Use `/prefs metrics` to change this live for the next request, or change `refreshMs` in `metrics.json` (integer, 16–1000 ms) and run `/reload` to choose another cadence. This controls how often the extension publishes changed values, not the terminal's frame rate or provider throughput. The first token and final response update immediately.

Only live rates are smoothed (120 ms exponential time constant). Every delta is counted, with fractional estimates kept until formatting. TTFT and the completed measurements in the footer and dashboard are not smoothed. There is no timer between requests.

## Storage and privacy

Switches are saved atomically to `metrics.json` in Pi’s agent directory (normally `~/.pi/agent`). Defaults: `{"enabled":true,"persist":false,"refreshMs":33}`. A malformed file disables collection on startup with a warning. A failed settings change leaves the previous state in place. Correct the file and run `/reload`. No collection or timer runs in workers, RPC, JSON or print mode.

When recording is on, Pi receives one `model-metrics-turn` custom entry at turn end: timestamp, provider, model, effort, timings, status and stop reason, token counts, estimated units, rates and cost. It contains no prompts, response text, tool arguments, HTTP header values or raw errors. Custom entries are not sent to the model. This setting does not change Pi’s normal transcript storage.

Startup, reload and `/tree` read compatible entries on the active branch, even if recording is now off. Previously saved samples can therefore reappear after clearing the view. Up to 200 completed, memory-only samples follow their assistant entries on `/tree` and survive `/reload` in the same process and session. The reload handoff is tied to the same session manager and session ID. It does not write to the session, keep old UI handlers or resume in-flight timers. A session switch, a process restart or upgrading from a version that did not hand off measurements requires a new response before live timing is available, unless a saved sample exists.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
