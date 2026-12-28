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

`/perf` accepts the same arguments. In the dashboard, use **↑/↓**, **k/j** or the wheel to scroll, **PgUp/PgDn** to page, **Home/End** to jump, **d** for input tokens, cache reads/writes and USD cost, **c** to clear the view, and **q**, **Esc** or **Enter** to close.

## Reading the numbers

The top section shows the latest request. When there is room, two miniature charts show up to 24 samples for the **same provider and model**, oldest to newest. Each chart scales from zero to its own maximum. A dot marks a missing measurement or failed request. The comparison bars below use the fastest median decode rate as their reference.

The request table shows newest entries first. Column headings stay visible when you scroll. On narrower terminals use **d** for the full model ID, headers, TTFA, end-to-end rate and reasoning counts.

- Time starts just before the provider request, or at turn start if that hook is unavailable. **Headers** is the last observed HTTP response time, including any retries. Not all transports expose it.
- **TTFT** ends at the first nonempty thinking, text or tool-call delta, or tool-call start. **TTFA** excludes thinking. **Total** ends at the assistant message, before tool execution.
- **Decode TPS** divides output tokens by time after TTFT (total time if TTFT is unavailable). **E2E TPS** uses total time. The status uses E2E for decode spans under 80 ms. Parenthesized output counts are reasoning tokens already included in output.
- During prefill the status shows elapsed time. After the first token, `~` marks an estimate: first a count, then average decode speed and, after 800 ms, the recent speed in parentheses (up to two seconds). Text, reasoning and tool deltas are weighted by character type and calibrated against reported output per provider/model. Reported token counts replace estimates when available.
- The dashboard shows up to 200 turns, newest first. Summaries group by **provider and model**, excluding HTTP 4xx/5xx and assistant errors. TTFT and E2E are medians, decode is median/mean, and output is a sum. Unavailable timings and rates show a dash.

## Live display

During a request, a single clock updates the live estimates every 33 ms by default. Change `refreshMs` in `metrics.json` (integer, 16–1000 ms) and run `/reload` to choose another cadence. This controls how often the extension publishes changed values, not the terminal's frame rate or provider throughput. The first token and final response update immediately.

Only live rates are smoothed (120 ms exponential time constant). Every delta is counted, with fractional estimates kept until formatting. TTFT and the completed measurements in the footer and dashboard are not smoothed. There is no timer between requests.

## Storage and privacy

Switches are saved atomically to `metrics.json` in Pi’s agent directory (normally `~/.pi/agent`). Defaults: `{"enabled":true,"persist":false,"refreshMs":33}`. A malformed file disables collection on startup with a warning. A failed settings change leaves the previous state in place. Correct the file and run `/reload`. No collection or timer runs in workers, RPC, JSON or print mode.

When recording is on, Pi receives one `model-metrics-turn` custom entry at turn end: timestamp, provider, model, effort, timings, status and stop reason, token counts, estimated units, rates and cost. It contains no prompts, response text, tool arguments, HTTP header values or raw errors. Custom entries are not sent to the model. This setting does not change Pi’s normal transcript storage.

Startup, reload and `/tree` read compatible entries on the active branch, even if recording is now off. Previously saved samples can therefore reappear after clearing the view. In-memory samples follow their assistant entry on `/tree` (up to 200 retained) but do not survive a reload or session change.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
