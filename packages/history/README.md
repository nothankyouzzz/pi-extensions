# @nothankyouzzz/pi-history

Search and recall the active Pi conversation locally. `/history` opens a searchable browser over the current branch, and the `context_search`, `context_read` and `context_stats` tools give the model a bounded way to look up earlier user and assistant messages. These tools do not call a model, read other sessions or send messages.

After building the [workspace](../../README.md), run `pi -e ./packages/history` from the repository root. For a persistent installation, use `pi install ./packages/history`, then `/reload`. Targets Pi 1.12 and Node.js 24.

Use `/prefs shortcuts` to change the History Alt keys or the separate Sessions switch key. The defaults below apply until customized.

## `/history [literal query]`

Open the searchable browser, optionally with a query already filled in. Matching is a case-insensitive **literal substring** search, not regex or fuzzy search. Results are newest first. The browser searches all messages on the active branch, including original user and assistant messages from before compaction.

| Action | Key |
| --- | --- |
| Edit the search field | Type, Backspace, Delete, Left/Right, Home/End, Ctrl+U/Ctrl+K and other Pi input bindings |
| Move between results | Up / Down, Page Up / Page Down (Pi's selection bindings also work) |
| Switch filter | Tab / Shift+Tab between All, User, Assistant and Bookmarked |
| Preview selected message | The preview below the list keeps a fixed height as you move between messages. Enter opens the full preview; scroll with Up/Down or Page Up/Page Down; Enter or Esc returns to the list |
| Copy selected message | Alt+C |
| Ask about the selected message | Alt+A, or ? in expanded preview. Prefills [BTW](../btw) when available, otherwise the main draft. Nothing is sent. |
| Insert as a quoted block | Ctrl+Enter or Alt+I |
| Bookmark or unbookmark | Ctrl+B |
| Close | Esc or Ctrl+C |

Insertion appends a Markdown blockquote of the selected message to the **existing main draft** with the same spacing as `/btw`. It never sends the draft, replaces existing text or adds a session message. A `> **User** · 2026-01-01 12:00` or `> **Assistant** · …` header is included. Press Esc to close without changing the draft.

When the terminal is too narrow for a preview, the list gets the available rows. The browser uses terminal cell widths for CJK, wrapping and truncation. Enter expands the preview to read long messages without leaving the browser.

In RPC mode `/history [query]` returns a notification; print mode writes the text report to stdout and JSON mode writes it to stderr. The report is bounded to 12 results. A browser snapshot is taken when it opens; switching branches or shutting down the session closes it so it cannot show stale history.

## For agents

The tools read the same shared branch-local index as `/history`. They always rebuild it from `getBranch()` for each call, so adding messages or switching branches cannot leave stale results. Entry ids are the stable Pi session entry ids.

| Tool | Purpose |
| --- | --- |
| `context_search` | Find literal, case-insensitive matches in visible user and assistant text. Optional `role` (`all`, `user`, `assistant`) and `limit` (1–20, default 8). Pass `bookmarked: true` to restrict the search to bookmarks or use `nextOffset` as the next search `offset`. Each newest-first hit includes an entry id, role, timestamp, snippet, bookmark flag and `readOffset`. |
| `context_read` | Read one message by `id` from `context_search`. Optional `offset` and `limit` (default 4000, max 12000 characters). Use the hit’s `readOffset` as `offset` with a small `limit` (e.g. 800) to start near the match. The read checks the active branch without copying unrelated messages. Text is returned in pages; `hasMore` and `truncated` describe the bounds. |
| `context_stats` | Count user/assistant messages, bookmarks, truncated entries and the oldest/newest timestamps on the active branch. |

Tool output is JSON text. Unknown ids, off-branch ids and blank queries return an error result instead of reading another session. Tools and commands are not registered in worker processes.

## What is indexed and what is not

- Included: visible text from `user` messages and `assistant` text blocks on the active branch. Original messages from before a compaction entry remain in `getBranch()` and are therefore searchable unless they are on another branch.
- Excluded: hidden thinking and redacted reasoning, signatures, tool calls and tool arguments, tool results, shell (`bashExecution`) entries, compaction and branch summaries, extension-injected custom messages, custom entries, labels, images and all other non-message entries.
- Text is sanitized: terminal escape sequences, OSC links, C0/C1 controls, bidi overrides and tabs are removed or replaced before indexing. The index keeps at most 100,000 characters per message and flags longer messages as truncated. Snippets are one line, around the first match and bounded.

The browser caches its result list and rendered preview per query/filter/width so scrolling and redrawing do not rescan the branch. Search and read tools bound output; none writes to the session.

## Bookmarks

Ctrl+B toggles a bookmark stored as a branch-local custom session entry (`pi-history:bookmark`). Bookmarks do not enter model context and do not replace user labels on `/tree`. They follow the branch: switching to another branch hides bookmarks from the abandoned branch, and returning to that leaf restores them. The Bookmarked filter and `context_search`/`context_stats` reflect the same branch-local state.

## Privacy and limits

Everything in `/history` and the context tools runs locally from the current Pi session's `getBranch()` result. No additional session files are opened, no model is called and no content is copied unless you press Alt+C. Clipboard failures keep the browser open and suggest Ctrl+Enter/Alt+I as a fallback. Screens and tool replies contain conversation text, so treat them as sensitive as the conversation itself.

## Also in this package

- `/recap` shows the latest user question, latest visible assistant reply and counts of top-level tool results and errors on the active branch. Edits count successful `edit`, `write` and non-preview `workspace__edit` calls, including recorded nested calls, once per operation rather than per file. `partial` means the session record may be missing evidence. This is a local report, not a model summary.
- `/sessions [all]` browses saved sessions for this project (or all projects with `all`), previews visible messages on request, and asks before switching the current session. Ctrl+P persists a pin, Ctrl+A archives or restores, Ctrl+R sets a local name (submit empty to clear). Tab cycles all active, pinned and archived views. `/sessions archived` opens the archive directly. Changes are kept in `history-sessions.json` under Pi’s agent directory; they never rewrite or delete the original conversation. Listing reads the header and up to 256 KiB at each end rather than building a full text index. For large files `partial` replaces the message count; names outside these ranges may be missing, and a missing first question falls back to the session ID. Preview loads asynchronously on request, reading up to the last 8 MiB and following the newest leaf backwards for at most five visible messages. It can show fewer in large sessions.

- [`/recall <literal>`](SEARCH.md) searches saved messages in this project. A wider search needs `/recall --all <literal>` and confirmation. Agent access requires `--history-search-agent` at startup or a temporary, confirmed selection in `/prefs history`. Visible messages may still contain sensitive text.
- Set a profile default and delay with `/prefs recap`, or opt in with `--recap-on-return` at startup or `/recap --recap-on-return` for one session. Resume or the first user input after the idle delay (five minutes by default) offers a count-only notice. `/recap --no-recap-on-return` disables the notice. The full report includes pending decisions reported through Activity.
- In an expanded preview, press **s** with [pi-actions](../actions) installed to select a range of lines. [Context](../context) can open a preview directly by stable entry id.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
