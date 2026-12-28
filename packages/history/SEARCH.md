# `/recall` · Cross-session search

Search visible user and assistant text across saved sessions without changing them. The command is local and read-only. It never calls a model, copies text, switches sessions or appends entries.

## Commands

| Command | Scope |
| --- | --- |
| `/recall <literal>` | Saved sessions for the current project only |
| `/search --all <literal>` | Saved sessions from all projects, after an explicit confirmation dialog |

Matching is a case-insensitive **literal substring**, not regex or fuzzy search. Sessions and matching messages are ordered newest first. Results cite the stable session file path and entry id.

In the TUI, results open in an overlay. Up/Down moves between results; **Enter** opens the exact cited message, read from its session file and shown in place; Esc returns to the list and closes it. When results are capped or session data was skipped/truncated, the overlay title includes `partial`. Viewing a citation does not switch sessions or mutate any file. In RPC/print/json modes, `/search` prints a bounded text report. `/search --all` refuses to run when no confirmation dialog is available.

## Agent access (opt-in, default off)

No model tool is registered by default. Confirm temporary access in `/prefs history` (revoked on branch change, reload or resume; an inactive registration may remain), or start Pi with:

```bash
pi --history-search-agent
```

This registers `history_search_sessions`. It searches only the current project's saved sessions and never lists or reads other projects. It takes a literal `query` and optional `limit` (1–20, default 8), and returns JSON citations with `path`, `entryId`, `role`, timestamp, session id and a short snippet. Hidden reasoning, tool calls and results, shell entries, summaries, system/custom messages and images are excluded.

## Bounds and privacy

- Discovery reads up to 16 KiB of each JSONL header under the active session directory (all Pi project folders only with `--all`). It keeps a bounded shortlist sorted by file modification time, not an index of all conversation text. Malformed headers and symlinks are skipped. Current-project and agent searches also enforce exact resolved `cwd` equality themselves, including in the standard session directory. Files are opened read-only with `O_NOFOLLOW` and `O_NONBLOCK`.
- Each JSONL file is streamed in bounded 64 KiB UTF-8 chunks; a multi-byte character split across chunks still decodes. A line is skipped if it exceeds 1 MiB.
- Defaults: at most the newest 16 MiB per file, 64 MiB total for `/recall` (16 MiB for the agent tool), 200 session files, 40 results in the TUI (12 in text reports; at most 50). The result reports when bounds, unreadable files or result limits were hit.
- Only visible text from `user` and `assistant` messages is matched and shown, using the shared `visibleText` / `visibleMessage` projection and sanitization. Snippets are single-line and around 140 characters; previews show the full cited visible text.
- Cancelling the command/tool signal stops reading at the next chunk. Session files are never written.
- Treat search results and previews as sensitive as the conversation itself. Other projects are only read after confirming `--all`; the agent tool cannot request that scope.
