# @nothankyouzzz/pi-context

`/context` answers two different questions: **How much space is left?** and **What's taking it up?** The first uses Pi's current usage. The second is a local estimate, not a provider token count. Inspecting context never starts a model request, compacts history or adds a session entry.

## Use

After building the [workspace](../../README.md), run `pi -e ./packages/context` from the repository root. For a persistent installation, use `pi install ./packages/context`, then `/reload`. Targets Pi 1.12 and Node.js 24.

| Command | View |
| --- | --- |
| `/context` | Window, remaining space, automatic compaction threshold and estimated contributions |
| `/context messages` | Messages by role, plus the tool calls, images and reasoning blocks already included in those totals |
| `/context tools` | Active declarations by size, then tool results grouped by name, including results from tools that are no longer active |
| `/context heaviest` | Individual messages, definitions and the system prompt ranked together. `#1` means the first non-system message in the current projection, not the first message ever recorded. |
| `/context text` | Plain aggregate summary without an overlay |

Use **Tab / Shift+Tab**, **← / →** or **1–4** to switch tabs. Scroll with **↑ / ↓**, **j / k**, **Page Up / Down** or **Home / End**. Pi's selection keybindings also work. In fullscreen mode you can click a tab or use the wheel. **Esc**, **q** or **Enter** closes the panel. Reopen it for a fresh snapshot.

**c** asks Pi to copy the aggregate summary, regardless of tab. It includes fixed labels and numbers only: no prompt, messages, reasoning, tool names or arguments, paths, credentials or session identifiers. Nothing is copied automatically. The Tools and Heaviest views show tool names but never content previews. In RPC mode the command sends a notification; print mode uses stdout and JSON mode uses stderr. Use `/context text` to share a report without tool names.

## Reading the numbers

- **Pi reported** comes from `getContextUsage()`, which can combine the last response's usage with estimates for later messages. It is not cumulative session billing. A missing total stays **unknown**, even if local estimates are available. This can happen just after compaction.
- **Remaining** is the window minus Pi's reported usage. Pi's automatic compaction check uses a lower boundary: window minus the configured reserve. For example, a 100,000-token window with a 10,000-token reserve and 85,000 tokens used has 15,000 free but just 5,000 until the threshold. Pi checks for usage **above** the boundary. The inspector asks Pi to resolve the merged settings for the current model, including exact `provider/modelId` overrides. Disabled automatic compaction has no threshold.
- **Estimated subtotal** counts the current system prompt once, the name, description and input schema of each active, visible tool, and Pi's projected messages. It uses Pi's rough token estimator, not a tokenizer. Saved system checkpoints and patches are not added again. Missing declarations are marked unknown and excluded from the subtotal.
- **Unattributed** is how much higher Pi's number is than the subtotal. **Overestimate** is the opposite. Category sizes are never rescaled to close the gap.

## Reading the display

On wide terminals the overview shows a map of the entire window. Read the squares left to right, then top to bottom. Filled squares show usage, hollow squares the unattributed difference, dots the available space and hatched squares the compaction reserve. Each cell represents an approximate amount shown under the map. A small contribution may not fill a whole square; the numeric columns retain its value and share of the window.

If estimates exceed reported usage the map shows a single used region rather than a fictitious split. Unknown usage or a small terminal gives a compact numeric view. The Messages, Tools and Heaviest tabs compare items against the largest in the same section with thin bars. **Share** remains the percentage of that group's total (the estimated subtotal for Heaviest), not the bar length.

The projection follows the active branch, honors replacements and omissions, and includes summaries and retained messages after compaction. Pi's message conversion excludes `!!` shell commands. Tool result details and nested usage are not added. Image estimates use Pi's heuristic, not base64 length; when `images.blockImages` is enabled, image blocks are counted but excluded from the estimate. Only available reasoning text is estimated, not opaque signatures. Model-specific replay, hidden reasoning, dynamic descriptions, provider formatting and request-time extensions can all change what reaches the model.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
