# @nothankyouzzz/pi-clipboard-images

Paste a screenshot into Pi and see `[image #1]` instead of a temporary file path. On send, the selected model receives an image attachment. Delete the placeholder before sending, or press **Alt+I** to review staged images, to omit one.

## Try it

From a built [workspace](../../README.md), run:

```sh
pi -e ./packages/clipboard-images
```

For persistent use, run `pi install ./packages/clipboard-images`, then `/reload` in existing sessions. Use Pi's configured image-paste shortcut (normally Ctrl+V). For example:

```text
[image #1] Which part of this error should I check first?
```

## Review or remove staged images

Press **Alt+I** (customizable in `/prefs shortcuts`, then `/reload` when idle) in the main editor to open the staged-image review. It lists the image placeholders currently in the draft:

- **Up/Down** (or `j`/`k`) selects an attachment; **Del** or **Backspace** removes it from the draft and from the pending send; **Esc**, **Enter** or `q` closes the review without changing the draft.
- Removing an attachment deletes only its `[image #N]` placeholder occurrences. All other prose and spacing stay exactly as written.
- On terminals where Pi detected inline images, the selected attachment shows a thumbnail preview. Other terminals show the placeholder, MIME type and a text fallback. Thumbnails never show file paths.
- Before a thumbnail renders and again before send, the temporary file is checked against the file that was pasted. If it changed or disappeared, the review shows a warning instead of a thumbnail and the send is cancelled.
- Pressing **Alt+I** with no placeholders in the editor only shows a notice. The shortcut does not conflict with Pi's default bindings or the drafts extension's Alt+S.

## What gets sent

- Only image placeholders produced by a clipboard paste in this editor refer to attachments. Typing a file path does not upload it. Slash commands and shell input keep their paths.
- If images are disabled, the selected model lacks image support, or the temporary file changed or disappeared, the send is cancelled. Remove the placeholder or paste the image again.
- A cancelled handoff can be retried without losing the attachment. Navigating the session tree, starting another session or reloading Pi clears pending attachments; restored placeholders never attach old files, and new pastes use fresh placeholder numbers.
- Pi still normalizes images to model limits. Only the generated resize note is hidden from the transcript.

This extension uses Pi's own clipboard reader. It does not replace another custom editor or read the clipboard in noninteractive mode. If no placeholder appears, check Pi's image-paste shortcut and whether another extension owns the editor.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
