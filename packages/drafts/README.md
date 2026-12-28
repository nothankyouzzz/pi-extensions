# @nothankyouzzz/pi-drafts

Temporarily stash editor drafts in memory and bring them back without sending them.

## Try it

From a built [workspace](../../README.md), run:

```sh
pi -e ./packages/drafts
```

For persistent use, run `pi install ./packages/drafts`, then `/reload` in existing sessions.

## Shortcut

- `Alt+S` with text in the editor stashes it and clears the editor.
- `Alt+S` with an empty editor restores the latest stashed draft.
- Existing draft text is never overwritten by a restore in this flow.

`Alt+S` has no default Pi keybinding conflict. Use `/prefs shortcuts` to rebind the editor and draft-browser Alt shortcuts separately. Editor changes require an idle `/reload`.

## `/drafts`

Opens an overlay listing drafts for the current branch, newest first.

| Key | Action |
| --- | --- |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn` | Move selection |
| `Space` | Toggle full preview (scroll with arrows, `PgUp` / `PgDn`, `Home` / `End`) |
| `Enter` | Switch: replace the editor with the selected draft and stash the current editor text first |
| `Alt+I` | Insert: append the selected draft below the current editor text without replacing it or consuming the draft |
| `Delete` / `Alt+D` | Remove the selected draft |
| `Esc` | Close (or leave preview first) |

Mouse wheel scrolls the list or preview; clicking a row selects it. Switching at the stashed-draft limit swaps drafts without dropping either side. If the editor cannot be updated, the stash is restored and the editor is left unchanged. Nothing is ever sent or submitted automatically.

## Limits and scope

- Memory only: no files, settings, session entries or hidden persistent data. Drafts disappear on `/reload`, session replacement, shutdown or `/tree` branch navigation.
- At most **20 drafts**, **50,000 characters** each per branch. Overflow or oversized drafts are rejected without clearing the editor.
- Stashing the same text again moves it to the newest position instead of keeping a duplicate.
- Drafts are bound to the current session branch; changing branches resets the list. Agent tools are not registered, and no activity events or model calls are emitted.
- Worker sessions (`isWorker()`) skip the extension entirely.

## Images

[`pi-clipboard-images`](../clipboard-images) replaces pasted images with `[image #N]` placeholders whose attachments live in its own session-local map. A text-only stash cannot preserve that map or safely reattach an image later, so drafts containing `[image #N]` are rejected by `Alt+S`, and switching away from an editor containing such a placeholder is refused. Insert (`Alt+I`) into an editor that already has an image placeholder only appends text and leaves the placeholder in place.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
