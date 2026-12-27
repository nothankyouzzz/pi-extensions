# @nothankyouzzz/pi-clipboard-images

Paste a screenshot into Pi and see `[image #1]` instead of a temporary file path. On send, the selected model receives an image attachment. Delete the placeholder before sending to omit that image.

## Try it

From a built [workspace](../../README.md), run:

```sh
pi -e ./packages/clipboard-images
```

For persistent use, run `pi install ./packages/clipboard-images`, then `/reload` in existing sessions. Use Pi's configured image-paste shortcut (normally Ctrl+V). For example:

```text
[image #1] Which part of this error should I check first?
```

## What gets sent

- Only image placeholders produced by a clipboard paste in this editor refer to attachments. Typing a file path does not upload it. Slash commands and shell input keep their paths.
- If images are disabled, the selected model lacks image support, or the temporary file changed or disappeared, the send is cancelled. Remove the placeholder or paste the image again.
- A cancelled handoff can be retried without losing the attachment. Reloading Pi clears pending attachments, so paste again after a reload.
- Pi still normalizes images to model limits. Only the generated resize note is hidden from the transcript.

This extension uses Pi's own clipboard reader. It does not replace another custom editor or read the clipboard in noninteractive mode. If no placeholder appears, check Pi's image-paste shortcut and whether another extension owns the editor.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
