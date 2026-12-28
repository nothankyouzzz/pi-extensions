# @nothankyouzzz/pi-memory

Keep local notes that you explicitly review and reuse. Memories are never injected into model context automatically.

## Try it

From a built [workspace](../../README.md), run:

```sh
pi -e ./packages/memory
```

For persistent use, run `pi install ./packages/memory`, then `/reload` in existing sessions.

## `/memory`

Open the review panel for the current project. Project notes are the default; global notes are only shown or written when you deliberately select them with `--global` or switch the panel with `Tab`.

| Key | Action |
| --- | --- |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Select a note or pending proposal |
| `Space` | Toggle full preview with source ids; scroll long text in preview |
| `Enter` | Append the selected note to the draft, or approve the selected pending proposal |
| `a` | Approve the selected pending proposal |
| `s` | Move the selected pending proposal between project and global scope (still pending) |
| `e` | Correct the selected note or pending proposal (notes ask for confirmation) |
| `d` / `Delete` | Delete the selected note or decline the proposal after confirmation |
| `Tab` | Switch the panel between project and global views |
| `Esc` | Leave preview, then close |

Reuse only appends to the existing draft. It never replaces the draft, sends it or injects the note into a model request. The panel closes on branch navigation (`session_tree`), shutdown, or when an action is chosen. Pending panels and confirmation dialogs are refused if the session, project or branch changes before they finish.

## Commands

```text
/memory [--global]
/memory add [--global] [text]
/memory correct [--global] <id> [text]
/memory delete [--global] <id>
/memory use [--global] <id>
```

- `/memory add` opens the editor for new text when omitted, then requires confirmation before saving. Use `--global` only when you want the note visible from every project.
- `/memory correct` prefills the editor when text is omitted and asks for confirmation before replacing a saved note. The original source is preserved.
- `/memory delete` requires confirmation.
- `/memory use` appends the note to the current editor draft without sending it.
- In non-interactive modes, `/memory` only prints the scoped list (with source ids); it never asks for or applies changes.

## Agent proposals

The tool `memory_propose` is **off by default**. Enable it temporarily with `/prefs memory` (revoked on branch change, reload or resume) or explicitly with `pi --tools +memory_propose` to let the agent store an **untrusted proposal** in the local review queue for the current project. It never saves a note, reads or returns existing notes, returns file paths, or starts a conversation turn. Proposals remain pending in `/memory` until you approve, correct, change scope or decline them. Approval creates the note with the proposal's original session and entry ids.

The tool asks the agent not to include secrets, credentials or paths. You still review the proposed text before approving it. This package does not scan or redact note contents.

## Scope, sources and storage

- Notes live in the user agent directory at `memory.json` (`getAgentDir()`), using atomic preferences writes. Nothing is stored in a project-local `.pi` directory or as executable config.
- Project notes are grouped by a one-way hash of the session working directory; the directory path is not stored. Switching projects hides other projects' notes. Global notes are shared across projects and are shown only in the global view or through an explicit `--global` selection.
- Each note and proposal stores `source.sessionId` and `source.entryId` (the current session leaf at capture time, or `null` when no entry exists). Corrections, scope changes and approval preserve this original source.
- Data is validated on load: version, allowed fields, scope/project keys, ids, text length and source ids. Invalid or corrupted storage is reported and never overwritten.
- Limits: 4,000 characters per note, 200 saved notes and 50 pending proposals. Text controls (other than newlines and tabs) are rejected.
- Worker sessions (`isWorker()`) skip the extension entirely: no commands, tools or handlers are registered.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
