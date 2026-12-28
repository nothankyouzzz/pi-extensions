# @nothankyouzzz/pi-session-cwd

Use `/cd` to continue a Pi conversation in a different working directory without leaving the TUI. Tested on Pi 1.12.0 and Node 24. This extension adds one local command, not a model tool.

## Install

From the [workspace root](../../README.md), run `pi install ./packages/session-cwd`, then `/reload`. Use a user-level installation so the command is still available after you leave a project.

## Use

```text
/cd ~/src/pi-extensions
/cd ../another project
/cd "/path with spaces"
/cd -
```

Tab completes directories and bookmark names after `--to` or `--unpin`. Paths are relative to the **active session**, not the shell that launched Pi. Use `/cd` alone for a prompt or `/cd -` for the previous directory on this branch. The target must already exist. Esc cancels the selection.

### Working directory bookmarks

Save frequently used directories explicitly and reuse them with the same validation, project-trust flow and Move/Fork confirmation as `/cd`:

```text
/cd --pin work
/cd --pin docs ~/src/docs
/cd --pins
/cd --to work
/cd --unpin work
```

- `--pin <name> [path]` stores the canonical directory, or the current session directory when `path` is omitted. Reusing a name replaces its directory.
- `--pins` lists saved bookmarks and their paths. `--unpin <name>` removes one.
- `--to <name>` resolves the saved directory and runs the normal `/cd` flow, including confirmation and the session’s Move/Fork rules.

Bookmarks are stored only by explicit `--pin`/`--unpin` commands in `session-cwd.json` under Pi’s agent directory (normally `~/.pi/agent`). Normal `/cd`, history and `/cd -` never save paths automatically. Names are 1–64 non-whitespace printable characters; stored paths must be absolute. Invalid or malformed bookmark files are reported and left unchanged.

- **Move** keeps the ID, creation time, original parent and history. After Pi activates the destination, the original session file becomes a backup ending in `.jsonl.moved`, no longer listed by `/resume`.
- **Fork** gives the destination a new ID and leaves the original in place. The source file is recorded as its parent if one exists. Files opened outside Pi-managed storage can only be forked.

Both transfer the **whole conversation tree**, including other branches, labels, messages, file contents in past tool outputs and native compaction entries. A hidden custom entry anchors the chosen branch and remembers the previous directory. No project files are moved, historical paths are not rewritten, and the extension makes no model requests. If the session, branch or working directory changes while a path prompt or Move/Fork confirmation is pending, `/cd` refuses to switch and leaves no staged file.

## What changes

Pi switches sessions through its normal resume and project-trust flow. Relative tool paths, `!pwd`, the current system prompt and project resources follow the destination. Historical messages may still contain prior project instructions or absolute paths. Only choose projects you trust with this conversation. Switching tears down the old runtime; finish background work and save drafts first. It does not change your parent shell's directory.

Pi's default storage follows the new directory. An existing custom session directory is retained; use the same storage settings on subsequent launches. If you chose **Continue** after a folder rename, `/cd .` can persist the new location. Sessions started with `--no-session` cannot be transferred.

## Recovery

Do not open the same session in multiple Pi processes while moving. The new JSONL is written privately and published with a hard link on the destination filesystem. A veto discards the unchanged staged copy. If the original changed during activation, both files are kept. Check `/session` to identify the active file before continuing.

A move leaves a full backup next to the original, so repeated moves consume space. To recover, close Pi, preserve any newer work separately, and remove the final `.moved` suffix from the desired backup without overwriting an existing file. Avoid leaving two active copies of one ID. Existing external links to the old filename do not follow a move.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
