# @nothankyouzzz/pi-btw

Ask a question without adding a turn to your main Pi conversation. The temporary window uses your current model, streams Markdown and keeps the editor ready for follow-ups. No worker, tools or second session file.

From the [source checkout](../../README.md), run `pnpm build`, then `pi -e ./packages/btw`. Disable any other extension registering `/btw` first.

```text
/btw Why did we choose this approach?
/btw --fresh What is an ANSI foreground reset?
```

Omit the question to open the editor without making a model request. Use `/btw -- --fresh` to ask about the literal flag. In RPC mode a single reply is returned as a notification. In print mode supply a question to receive the answer on stdout.

## In the window

| Action | How |
| --- | --- |
| Send a question | Enter. Use Shift+Enter or Ctrl+J for a new line with Pi's default bindings. |
| Read earlier lines | Mouse wheel or PgUp/PgDn. When the draft is empty, Home jumps to the start and End resumes following the stream. |
| Select a reply | The highlighted bar marks the selected answer. Click a turn or use Tab (older) and Shift+Tab (newer). |
| Copy selected Markdown | Alt+C |
| Return an answer to Pi | Ctrl+Enter or Alt+I closes the window and appends the selected Markdown to the current main draft. It **does not send** the draft. |
| Hide without discarding | Alt+M when idle (Minimize). Run `/btw` to resume the same model, snapshot and draft; `/btw --clear` discards it. |
| Stop or close | Esc stops a running reply. Press Esc when idle to discard the window. |

One hidden chat can be retained in memory until a branch change, session switch, reload or exit. A separate new chat cannot overwrite it. Closing with Esc still discards the open window. Other extensions such as [pi-diff](../diff) can prefill a question; nothing goes to a model until you submit.

Change the three Alt bindings from [`/prefs shortcuts`](../settings) when pi-settings is installed. Changes apply when the window opens. Alt+M replaces Alt+H to avoid common WezTerm pane navigation bindings.

Some terminals send plain Enter for Ctrl+Enter. Use Alt+I there. While a reply streams, you can type the next question. It is not queued automatically. Stopping or failing restores the question for editing unless you have already started a new draft. Cancelled or failed turns are excluded from follow-ups.

## Context and privacy

- Normal mode takes **one snapshot at opening** of the active branch after compaction. Later main-chat changes do not enter the side chat. The selected provider receives your questions, prior completed side turns and this snapshot. Requests can cost money.
- The visible transcript uses Pi's text serializer (including tool calls and limited tool results, not hidden thinking or original image data). It keeps recent whole messages up to 120,000 UTF-16 units, lowered to twice the model's context window for smaller models. If the newest message alone exceeds the budget only its tail is kept. **Recent only** indicates clipping. This is a size heuristic, not a token guarantee.
- Provider-managed checkpoints are handled separately by [pi-contracts](../contracts) and the original provider. If that context is unavailable, BTW stops before dispatch rather than silently losing it.
- **`--fresh`** skips the parent projection and checkpoint entirely. Later questions in that window still share its own conversation.
- BTW keeps the thread in memory. It never writes messages to the parent or runs a tool. This does not disable Pi's own command history, terminal scrollback, clipboard history or provider retention policies.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
