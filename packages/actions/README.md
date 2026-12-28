# @nothankyouzzz/pi-actions

Quote, copy or ask about a piece of text without replacing your draft or sending it. `/actions` and the `Alt+X` shortcut share one menu; `/btw` from [pi-btw](../btw) is prefilled when installed. Other extensions can pass a visible message or displayed diff to the same picker through the optional selection contract.

After building the [workspace](../../README.md), run `pi -e ./packages/actions`. For a persistent installation, use `pi install ./packages/actions`, then `/reload`. Targets Pi 1.12 and Node.js 24. The extension does nothing in worker processes.

## What Pi 1.12 exposes for selection

There is no public extension API for the text currently selected in Pi's transcript:

- Fullscreen transcript selection belongs to Pi's interactive renderer. With `fullscreenCopyOnSelect` enabled, selecting text copies it immediately; with it disabled, `app.message.copy` (`Ctrl+X`) copies the active selection, and otherwise that shortcut copies the last assistant message. No extension hook exposes the selected text either way.
- `ctx.ui.getEditorText()` returns the whole draft, not cursor or selection offsets.
- `ctx.ui.onTerminalInput()` delivers raw keyboard input, not transcript selections or mouse drags. This package does not register it and never captures keystrokes.
- The `selectedText` in Pi's `fork()` result is Pi restoring an earlier prompt, not a selection API for extensions.
- Pi exports `copyToClipboard` only; this package never reads the clipboard.

`/actions` therefore takes selected text in three explicit ways:

1. **Scoped message selection** — `/actions` or `Alt+X` opens a two-step picker over visible messages on the active branch, then lines inside the chosen message.
2. **Opt-in paste or typing** — `/actions paste` opens Pi's multiline editor dialog. Paste or type there, then pick an action. `/actions paste <text>` prefills that dialog for editing.
3. **Passed via the command** — `/actions quote|copy|ask <text>` uses the literal argument text. Leading/trailing whitespace is trimmed; tabs become two spaces; internal newlines and indentation survive.
4. **Passed by another extension** — History or Diff can hand over a visible message or displayed diff through the optional cross-plugin picker described below.

Text is sanitized before use: terminal escape sequences, bidi overrides and raw C0/C1 controls are removed. A selection is capped at 40,000 UTF-16 code units without splitting a surrogate pair and is marked `truncated` when clipped. Raw input is first bounded to 80,000 code units so a huge patch cannot dominate sanitization.

## Cross-plugin selection picker

Other extensions discover this picker with `selectionPicker(pi)` from `@nothankyouzzz/pi-contracts/selection` and call it with a visible message or displayed diff they already show:

```typescript
const pick = selectionPicker(pi);
if (pick) await pick(ctx, { text, label: "Diff · file.ts" });
```

`createActions` registers the matching `offerSelection` handler. The picker opens directly in line selection mode on the given text, without the message step; Esc closes it. The source label is sanitized to one line (at most 120 characters) and appears in the picker title, blockquote header and BTW prompt. Blank text is declined silently, without opening a picker or showing a notification. The shared action menu, TUI-only guard, clipping and truncation markers still apply, and the clipboard is never read. The offer is withdrawn on `session_shutdown` and registered again on `session_start`. The contract channel only discovers handlers and does not broadcast text; callers remain responsible for passing only text the user can already see.

## Command and shortcut

| Input | Effect |
| --- | --- |
| `/actions` or `Alt+X` | Open the picker for the active branch's visible messages. |
| `/actions quote <text>` | Append a quote of `<text>` to the existing draft. |
| `/actions copy <text>` | Copy `<text>` explicitly to the clipboard. |
| `/actions ask <text>` | Prefill BTW with `<text>` quoted, or append the prompt to the draft. |
| `/actions paste [text]` | Open the multiline editor, then choose an action for the entry. |

`/actions` argument completion offers `quote`, `copy`, `ask` and `paste`. Invalid arguments print usage; a bare action without text asks you to pass text or use `/actions paste`.

### Picker keys

| Step | Keys |
| --- | --- |
| Pick a message | Up / Down / Page Up / Page Down (also Pi's `tui.select.*` bindings and `j`/`k`), Enter choose, Esc close, mouse wheel scroll |
| Select lines | Up / Down / Page Up / Page Down move the cursor, Space mark or clear the range start, `a` select the whole message, Enter use the current line or marked range, Esc return to the message list |

Message rows show the role, excerpt and, when wide enough, the entry time. Line rows preserve indentation and show blank lines as `␤`. Rendering uses terminal cell widths for CJK, wide characters and truncated rows.

## Actions

| Action | What happens | What never happens |
| --- | --- | --- |
| Quote into draft | Appends a Markdown blockquote to the **existing** draft after a blank line, just like `/btw` and `/history`. The header names the role, entry time and partial line range, for example `> **Assistant** · 2026-12-28 21:30 · lines 2–3 of 4`. | Replacing existing draft text, sending the draft or writing to the session |
| Copy selection | Calls Pi's `copyToClipboard` with the selected text only after this explicit choice. Failure reports an error and leaves the draft and session unchanged. | Reading the clipboard, copying on open, copying without choosing this action |
| Ask in BTW | Calls `askSideQuestion` from `@nothankyouzzz/pi-contracts/side` with the blockquote and `Explain this selection.`. BTW opens prefilled without a model request. If no side editor handles the offer, the same prompt is appended to the existing draft. | Sending the prompt, queuing a message, starting a model turn or replacing an existing draft |

The BTW quote is clipped to 8,000 characters plus an ellipsis before the question, keeping the handoff bounded. The selection itself can still contain up to 40,000 characters for quoting and copying.

`Quote into draft` and the BTW fallback require interactive TUI mode. In RPC mode Pi's `getEditorText()` returns `""`, so appending there would overwrite the client's real draft; those actions refuse with a warning instead. Explicit `/actions copy` still uses Pi's host-side clipboard in RPC. In print mode `/actions` only reports warnings to stderr and never edits anything.

## Scoped selection and privacy

Only visible text from `user` messages and `assistant` text blocks on the active branch is offered. Hidden thinking and signatures, tool calls and arguments, tool results, shell entries, compaction and branch summaries, extension messages, custom entries and images are excluded. The picker takes one branch snapshot when it opens; switching branches or shutting down the session closes it so a stale snapshot cannot apply.

Everything runs locally. No session files are opened, no model is called, no message is sent and no entry is written. Reading the current draft happens only to append to it while preserving its existing text. Screens and notifications contain conversation text, so treat them like the conversation itself.

## Shortcut and lifecycle notes

The editor shortcut is configurable via `/prefs shortcuts` and an idle `/reload`. The default `Alt+X` is not assigned by Pi's default keybindings and avoids other extensions' bindings: History uses `Alt+A`/`Alt+C`/`Alt+I` inside its browser, Drafts uses `Alt+S`, image paste uses `Ctrl+V`/`Alt+V`, and the editor uses `Alt+B`, `Alt+F`, `Alt+D`, `Alt+Y` and `Alt+Z`. The picker's `Space` and `a` keys are handled only while its overlay has focus. `Alt+X` fires from Pi's main editor; custom editor components may need to forward it.

The extension skips registration when `isWorker()` is true. `session_start`, `session_tree` and `session_shutdown` close any open picker and invalidate a pending action before it can touch the draft.

## Verification

`pnpm --filter ./packages/actions check` and `pnpm --filter ./packages/actions test` cover visible-only indexing, line-range metadata, sanitization and surrogate bounds, unrelated-role exclusion, CJK row widths across narrow terminals, native key navigation, explicit copy (including failure), BTW prefill and draft fallback, draft preservation without sends or session writes, escaping and cancellation, branch-change invalidation, worker skip, non-TUI guards, and the cross-plugin offer (direct line mode, source label in the prompt, blank decline, Esc close, huge-patch clipping and shutdown/start registration).

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
