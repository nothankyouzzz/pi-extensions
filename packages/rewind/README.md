# @nothankyouzzz/pi-rewind

Opt-in, memory-only checkpoints for Pi text edits and [versioned batches](../workspace-tools). Review a per-turn change, preview its diff and restore one existing file when its current contents still match the recorded result.

```sh
# After pnpm install and pnpm build at the workspace root:
pi install ./packages/rewind
# Or try it for one invocation:
pi -e ./packages/rewind
```

Use Pi 1.12 with Node 24 or newer and a trusted project (`/trust`). Capture is **off by default** and starts only after `/rewind on` in the current session.

## Commands

- **`/rewind on`** — opt in for this session. Requires project trust and an idle Pi. The footer shows `Rewind: on · N`.
- **`/rewind off`** — stop capturing new changes. Recorded changes stay available for review and restoration until the session changes; status clears.
- **`/rewind list`** — plain-text list, newest first, with checkpoint ID, turn, tool, path and whether pre-edit content exists.
- **`/rewind`** — interactive TUI. Move with arrows or `j`/`k`, Enter opens the preview, scroll the diff with arrows, Page Up/Down, Home or End, `r` asks to restore, `e` exports the recorded pre-edit text to a temporary copy, Esc returns, `q` closes.

The TUI only returns a restore or export request. Restoration always closes the preview and asks in a separate confirmation dialog before writing.

## What is captured

Successful Pi `edit`, `write` and `workspace__edit` calls, grouped by turn and file. Batch edits report their committed file identities; failed and dry-run batches do not issue change records.

- Several `edit`/`write` calls to one file in the same turn become one checkpoint: the content before the first change in that turn and the content after the final change. Separate files are separate checkpoints, and a later turn creates a new checkpoint.
- Failed calls and other tools (`bash`, custom tools, user shell edits) are ignored. Files changed outside Pi are not captured, so a restore may refuse.
- A missing file before a `write` is recorded as a created file. It has no pre-edit text and is **review only**; rewind never deletes created files.
- History is session-local memory only. It keeps at most **32 file changes** and **2 MiB** of recorded text (before plus after); the oldest checkpoints are dropped first. At most 64 distinct files are considered in one turn. Loading the extension registers hooks and a command only; it records nothing until `/rewind on`.

Each file must pass all border checks at capture and restore time:

- Trusted project, canonical current workspace root, and a lexical path inside it.
- No `.git` path segment and no sensitive path by name or directory. The heuristic rejects `.env` files, `.ssh`/`.gnupg`/`.aws`/`.kube`/`.docker`/`.azure` segments, segments named `secret`/`secrets`/`credential`/`credentials`, `.npmrc`, `.netrc`, `.git-credentials`, private-key names and common credential extensions. **Contents are not scanned for secrets.**
- A regular UTF-8 text file, no NUL byte, no invalid UTF-8, at most **256 KiB**.
- No symbolic link as the file or any parent below the workspace root, and no hard link (`nlink > 1`).

## Restoration and export

Restoring a single tracked edit:

1. Select a restorable checkpoint, open its preview, then press `r`.
2. Confirm after the preview closes. The current file is re-read after confirmation; if it no longer exists, its text differs from the recorded post-edit text, or its identity changed, restoration is **refused** even though you confirmed.
3. Before writing, the current contents are saved to a new mode-`0600` temporary file under the OS temporary directory. Its path is reported on success. If the restore fails after that backup was created (for example, the session or trust changes or the write is refused), the temporary backup is removed and the checkpoint is kept.
4. Restoration requires the same trusted workspace, an idle Pi, an unchanged existing regular file with no symlink or hard link, exact equality with the recorded post-edit text, and the recorded post-edit file identity (device, inode and birth time). It atomically replaces the file through a same-directory temporary file and rename, preserving the current permission mode, then removes that checkpoint from the list. Restoring a later checkpoint refreshes the identity recorded for earlier checkpoints of the same file only when they still match the identity of the file just replaced. A same-text external replacement disconnects the earlier chain, so those checkpoints refuse to restore while legitimate consecutive restores keep working.

`e` in the preview exports the recorded **pre-edit** text to a new mode-`0600` temporary file and leaves the workspace untouched. Export still works when the file changed since the edit. Successful backups and exports are not deleted automatically; remove them when done.

### Exact limits

- No Git commands are run (no reset, stash, checkout or commit), no conversation entries or messages are written, no model call is made, and no agent tool is registered. Only `/rewind` can restore a workspace file, and only after explicit confirmation; `e` writes a new temporary export without touching the workspace.
- History is not persisted across reload, restart, new/resume/fork session or `/tree` navigation; those events clear it and disable capture. Turning capture off keeps current records until the session ends.
- Only regular text files inside the trusted workspace are handled. Binary files, files over 256 KiB, sensitive paths, `.git`, symlinks and hard links are skipped without modifying them.
- Created files cannot be restored or exported; their diff remains available for review. Deleted or externally changed files are refused on restore.
- Restoration preserves permission mode only; ownership, ACLs and extended attributes are not copied to the replacement inode. A same-text replacement by another writer is refused because device, inode or birth time changed, but a concurrent external writer changing the file in the final interval between the last check and rename cannot be fully prevented, and filesystems that do not report birth time fall back to device and inode only. Restore only while Pi and other writers are idle.
- Path filtering is name-based, not a content secret scanner. Do not enable capture in trees with secrets in ordinary text files.
- Temporary backup/export files remain on disk until you remove them and can contain file contents.

## Broader restoration: feasibility and limits

Extending rewind beyond one `edit`/`write` file is not safe with the current evidence:

- **Shell, custom tools and workers:** Pi's public hooks expose `tool_call` and `tool_result` for tools in this process, not filesystem effects. A `bash` command can write arbitrary paths and worker checkpoints live in another session's memory. Command text does not attribute individual file changes, and there is no cross-session checkpoint handoff. Those changes stay untracked.
- **Competing edits:** the baseline is read at `tool_call` and the result at `tool_result`. If another writer changes a file in between and a Pi `write` overwrites it, the checkpoint records the old baseline as `before` and the write output as `after`; the overwritten text is not observed. The test `a competing edit overwritten by a Pi write leaves no attributable trace` in [checkpoints.test.ts](test/checkpoints.test.ts) shows that a direct write and a write that overwrote a competing edit produce identical checkpoint fields. Any automatic or bulk restore would have to guess which text was the true predecessor.
- **Absent/new files:** there is no pre-edit content to restore, and deleting a created file can destroy later work or other links. Created files stay review only.
- **Multiple files:** each file is a separate checkpoint and confirmation. Replacement is atomic per file, not across files; a failed or refused file leaves earlier restored files in place, so there is no transaction or rollback.

**Safe next step (not implemented):** add a review-only attestation report, starting with an explicit manifest (paths and content hashes) that a shell or worker publishes for its own turn, or a before/after manifest captured around `bash` while clearly marked as unreliable under competing writers. Surface unattributed changes in `/rewind list` and never restore or delete them. The competing-edit test above is the first ambiguity such a report must flag before any broader restore is designed.

With [pi-diff](../diff), use `/diff session`, `/diff request` and `/diff last` to inspect these checkpoints in read-only mode. While capture is enabled, `change_summary` can request their metadata and bounded patches by path; returned content can enter model context and session history. These do not include arbitrary shell edits. Only the `/rewind` command offers export or restore.

## Development

```sh
pnpm --filter ./packages/rewind check
pnpm --filter ./packages/rewind test
```

Tests use isolated temporary directories and make no network, model or Git requests.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
