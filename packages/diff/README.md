# @nothankyouzzz/pi-diff

Review the project's Git changes inside Pi without leaving the conversation. `/diff` opens a read-only file picker with change counts and a scrollable patch for one file. The `change_summary` tool gives the model the same summary, optionally with one bounded patch. Nothing is committed, staged, checked out or sent to a model.

After building the [workspace](../../README.md), run `pi -e ./packages/diff`, or install the package and `/reload`. Requires a trusted project.

```text
/diff                  Working tree vs HEAD
/diff staged           Staged index vs HEAD
/diff branch           Current branch's commits vs a base branch
/diff session          Read-only per-turn edits captured by pi-rewind
/diff last             Most recent captured turn with edits (not all shell changes)
/diff request          All retained turns of the latest request with captured edits
/diff text             Plain summary without the overlay
```

## Views and keys

| View | What it compares |
| --- | --- |
| **Working** | Working tree vs `HEAD`: staged, unstaged and untracked changes together. In an unborn repository it compares against an empty tree. |
| **Staged** | Index vs `HEAD` (or an empty tree). Unstaged and untracked files are not included. |
| **Branch** | Committed branch changes vs a base branch, using the merge base. Base candidates are `origin/HEAD`, `origin/main`, `origin/master`, `main` and `master`, skipping the current branch. Working tree changes are not included. |

In the overlay, **Tab / Shift+Tab** or **1–3** switches views. **↑/↓**, **j/k**, **Page Up/Down** and **Home/End** move the selection or scroll the patch. **Enter** or **Space** opens the selected file. **Esc** closes the picker, or returns from a patch to the picker. **q** or **Ctrl+C** closes the overlay. The mouse wheel scrolls; clicking a file row opens it. On narrow terminals counts and hints collapse instead of wrapping.

In a patch, **[** and **]** jump to the previous or next hunk. The title and hint show the current hunk and its file line range from the patch's `@@` header (new-file lines, or old-file lines for a pure deletion). Press **i** to toggle on-demand file metadata and a hunk outline: on wide panels it opens as an opt-in split beside the patch, while narrow or short panels show a compact metadata strip above the patch. It is off by default, uses only the loaded patch and the scanned file row, and leaves **s** selection and **?** questions unchanged.

Untracked files appear with a `?` and an `untracked` label; their patch is produced by `git diff --no-index /dev/null <file>` when opened. Binary files report Git's binary message. Renames are intentionally shown as a deletion plus an addition (`--no-renames`) so paths are unambiguous.

### Asking about a file

Press **?** on a file (in the picker or while viewing its patch). The overlay closes with a short review question plus the selected file's diff, bounded to 4,000 characters and 120 lines. When a side editor (such as `/btw`) is available through `@nothankyouzzz/pi-contracts/side`, its editor is prefilled with the question; the user still has to send it explicitly. Otherwise the question is appended to the **main editor draft**, preserving any existing draft. Neither path submits the message, starts a turn or touches the session. Terminal control sequences are stripped from the excerpt.

## Wide split and persistent layout

The opt-in split is drawn inside the existing modal overlay. A persistent side pane that reflows the conversation is not available with Pi 1.12's public TUI API: `ctx.ui.setWidget()` places full-width lines above or below the editor, overlays (`ctx.ui.custom({ overlay: true })` or `tui.showOverlay(..., { nonCapturing: true })`) float above existing content without resizing or reflowing the transcript, and the header, footer and editor slots are full-width replacements. No public hook reserves columns beside the transcript, so a side pane would obscure it instead of reflowing it. The practical alternative is this opt-in in-panel split on wide terminals, retaining the overlay on narrow terminals; reopen `/diff` to refresh the snapshot.

## Attribution and privacy

- Working tree changes are **not agent-only**. They can include the user's own edits, other tools and earlier sessions. Working and staged labels say so, and the summary text and `change_summary` output repeat that working tree changes are not attributed to the agent. Branch view shows only commits ahead of the base.
- The viewer reads only Git metadata and diffs from the project directory supplied by Pi. It never reads an arbitrary file path directly. The tool's `path` argument must be repository-relative and must exactly match a file in the requested change list; absolute paths, `..` segments and unchanged files are rejected.
- `scanChanges` and `/diff` require `ctx.isProjectTrusted()` and run Git with the context's `cwd`, not a user-supplied directory. Workers (`isWorker()`) get neither the command nor the tool.
- Git runs through `spawn` with an argv array and no shell, in a read-only mode: `--no-pager`, `--no-color`, `--no-ext-diff`, `--no-textconv`, `--no-renames`, `--ignore-submodules=all`, `GIT_OPTIONAL_LOCKS=0`, literal pathspecs, and sanitized Git environment variables. Configured filter drivers and `core.fsmonitor` are neutralised so a diff cannot execute repository commands; if filter configuration cannot be inspected safely the view refuses instead of running.
- Output is bounded: at most 500 files listed with counts for all parsed files, scan commands stop at 512 KB, UI patches stop at 160 KB / 4,000 lines, tool patches at 24 KB / 600 lines, and model-facing text at 48 KB / 1,900 lines. A line-limited patch is marked truncated only when a line is dropped. The overlay is a snapshot taken when `/diff` opens; reopen it to refresh.
- Opened patches are cached per overlay up to 32 entries so revisiting a file avoids another Git call; older entries reload on demand. Hunk navigation, metadata and the split use only the bounded patch text and file metadata already present in the scan snapshot; no additional file is read.

## `change_summary` tool

Arguments (all optional):

- `scope`: `"git"` (default), `"request"` or `"session"`. The latter two require active `/rewind on`, read access and prior captures. A `path` includes bounded recorded patches. `current` means the file still matches that post-edit snapshot, not proof of authorship.
- `mode` (Git only): `"working"` (default), `"staged"` or `"branch"`.
- `path`: repository-relative path of one changed file, from that mode's list, to include its bounded patch.

With [Artifacts](../artifacts), large requested Git patches include an artifact ID. Codemode receives structured counts, path/status pairs and any requested patch. The result lists change counts and files, notes the scope (for example, working tree changes are not agent-only), and returns an error for an unknown or unsafe path. Non-repositories and a missing branch base return a plain explanation rather than crashing. No activity events are published and no model calls are made.

## Limits

- Branch base selection is automatic from a fixed candidate list; there is no `/diff branch <ref>` selector yet.
- Untracked rows show `untracked` instead of `+N -M` counts until their patch is opened.
- Git output is decoded as UTF-8 for display and argv; filenames with invalid UTF-8 bytes may not round-trip exactly.
- Very large repositories or diffs are truncated at the limits above, with a visible marker.

With [pi-actions](../actions) installed, press **s** in an open patch to select lines. Use Space to anchor a range, then Enter to quote, copy or prefill BTW. No follow-up is sent automatically.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
