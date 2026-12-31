# @nothankyouzzz/pi-context

`/context` answers two different questions: **How much space is left?** and **What's taking it up?** The first uses Pi's current usage. The second is a local estimate, not a provider token count. Inspecting context never starts a model request, compacts history or adds a session entry.

## Use

After building the [workspace](../../README.md), run `pi -e ./packages/context` from the repository root. For a persistent installation, use `pi install ./packages/context`, then `/reload`. Targets Pi 1.12 and Node.js 24.

| Command | View |
| --- | --- |
| `/context` | Window, remaining space, automatic compaction threshold and estimated contributions |
| `/context messages` | Messages by role, plus the tool calls, images and reasoning blocks already included in those totals |
| `/context tools` | Active declarations by size, then tool results grouped by name, including results from tools that are no longer active |
| `/context heaviest` | Individual messages, definitions and the system prompt ranked together. `#1` means the first non-system message in the current projection, not the first message ever recorded. Select a row and press **Enter** to open its visible source in History. |
| `/context text` | Plain aggregate summary without an overlay |

Use **Tab / Shift+Tab**, **← / →** or **1–4** to switch tabs. On Overview, Messages and Tools scroll with **↑ / ↓**, **j / k**, **Page Up / Down** or **Home / End**. On Heaviest, **↑ / ↓**, **j / k**, the page keys and the wheel move the item cursor, and **Home / End** jump to the first or last item. Pi's selection keybindings also work. In fullscreen mode you can click a tab. **Esc** or **q** closes the panel on every tab; **Enter** closes it on other tabs and opens the selected source in History on Heaviest. Reopen it for a fresh snapshot.

**c** asks Pi to copy the aggregate summary, regardless of tab. It includes fixed labels and numbers only: no prompt, messages, reasoning, tool names or arguments, paths, credentials or session identifiers. Nothing is copied automatically. The Tools and Heaviest views show tool names but never content previews. In RPC mode the command sends a notification; print mode uses stdout and JSON mode uses stderr. Use `/context text` to share a report without tool names.

### Opening a source in History

On the Heaviest tab, the selected row shows whether it has a source. Context maps each message row to the exact active-branch `SessionEntry` id provided by Pi's public `buildSessionProjection()` source entries; it never guesses by row index, label or text. Duplicate message texts therefore keep distinct ids, and a context-edited projection still points to its original message entry. Pressing **Enter** closes Context first, then asks the optional History extension to open that exact id. If History is not installed or enabled, Context reports that it is not available and nothing opens.

Only rows whose raw session entry is a message with visible user or assistant text can open History. System prompt and tool definition rows are live estimates; tool results, shell or extension messages, compaction and branch summaries, and messages without visible text explicitly show `Unavailable · <reason>` when selected and when Enter is pressed, instead of opening a nearby entry. If a context edit adds text to an entry that History does not index, it is still unavailable; if it edits a visible message, History shows the original raw entry. Opening a source never adds a session entry, and Context never displays message content or entry ids in the panel or copied summary.

## Reading the numbers

- **Pi reported** comes from `getContextUsage()`, which can combine the last response's usage with estimates for later messages. It is not cumulative session billing. A missing total stays **unknown**, even if local estimates are available. This can happen just after compaction.
- **Remaining** is the window minus Pi's reported usage. Pi's automatic compaction check uses a lower boundary: window minus the configured reserve. For example, a 100,000-token window with a 10,000-token reserve and 85,000 tokens used has 15,000 free but just 5,000 until the threshold. Pi checks for usage **above** the boundary. The inspector asks Pi to resolve the merged settings for the current model, including exact `provider/modelId` overrides. Disabled automatic compaction has no threshold.
- **Estimated subtotal** counts the current system prompt once, the name, description and input schema of each active, visible tool, and Pi's projected messages. It uses Pi's rough token estimator, not a tokenizer. Saved system checkpoints and patches are not added again. Missing declarations are marked unknown and excluded from the subtotal.
- **Unattributed** is how much higher Pi's number is than the subtotal. **Overestimate** is the opposite. Category sizes are never rescaled to close the gap.

## Agent-requested compaction

The only model tool in this package is `context_compact` (not registered in workers). In an interactive TUI, each request asks for confirmation before scheduling **one** potentially billable attempt after the current run settles:

- `context_compact {}` works like `/compact`. Omit `focus` by default so the [native Codex compactor](../openai/COMPACTION.md) can handle supported sessions.
- `context_compact {"focus":"Keep the migration decisions and outstanding tests"}` works like `/compact <message>`. The dialog shows the requested focus. A nonblank focus (up to 1,000 characters) requests a text summary instead of native Codex compaction.

A queued request is not a success receipt. New input, a model or branch change, an intervening compaction, an error or an abort cancels the request. If Pi is busy or a live work owner blocks compaction, the attempt is skipped, not retried. A failed Goal check can require attention without blocking compaction. The tool never starts a follow-up turn.

Pi still controls automatic compaction. This extension does not poll usage during runs, inject reminders, save handoffs or trigger pressure-based compaction. Old extension preferences and checkpoint entries are ignored, not deleted. Use [History](../history) to find earlier messages after compaction.

## Reading the display

On wide terminals the overview shows a map of the entire window. Read the squares left to right, then top to bottom. Filled squares show usage, hollow squares the unattributed difference, dots the available space and hatched squares the compaction reserve. Each cell represents an approximate amount shown under the map. A small contribution may not fill a whole square; the numeric columns retain its value and share of the window.

If estimates exceed reported usage the map shows a single used region rather than a fictitious split. Unknown usage or a small terminal gives a compact numeric view. The Messages, Tools and Heaviest tabs compare items against the largest in the same section with thin bars. **Share** remains the percentage of that group's total (the estimated subtotal for Heaviest), not the bar length.

The projection follows the active branch, honors replacements and omissions, and includes summaries and retained messages after compaction. Pi's message conversion excludes `!!` shell commands. Tool result details and nested usage are not added. Image estimates use Pi's heuristic, not base64 length; when `images.blockImages` is enabled, image blocks are counted but excluded from the estimate. Only available reasoning text is estimated, not opaque signatures. Model-specific replay, hidden reasoning, dynamic descriptions, provider formatting and request-time extensions can all change what reaches the model.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
