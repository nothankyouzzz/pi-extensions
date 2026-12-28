# @nothankyouzzz/pi-ask-question

`ask_question` lets Pi ask for a decision without making you type the option names. A single question submits directly. A batch has one tab per question and a review page where you can change any answer before sending it.

## Install

From the [workspace root](../../README.md), run `pi install ./packages/ask-question`, then `/reload`. Tested with Pi 1.12.0 and Node 24. This package registers a model tool, not a slash command.

## Example

Ask Pi to use `ask_question` to clarify the format and contents of a report. A call might look like this:

```json
{
  "questions": [
    {
      "id": "format",
      "header": "Report",
      "question": "How should I present the results?",
      "options": [
        { "label": "Table (recommended)", "description": "Compare measurements side by side." },
        { "label": "List" }
      ],
      "allow_custom": false
    },
    {
      "header": "Extras",
      "question": "What else should I include?",
      "options": [{ "label": "Sources" }, { "label": "Examples" }],
      "multi_select": true
    }
  ]
}
```

Supply at least one question. Each needs a nonblank prompt and two or more distinct, nonblank option labels. Add `(recommended)` at the start or end of a label to emphasize it without selecting it. The label is returned intact. Questions default to a single choice and allow a custom answer. `multi_select` also lets you combine listed choices with one free-text answer.

## Controls

| Key | Action |
| --- | --- |
| ↑ / ↓ or `k` / `j` | Move between choices. Home and End jump to the first and last rows. |
| Page Up / Page Down | Read long prompts and wrapped descriptions. |
| `p` | Preview the highlighted radio or checkbox option's complete label and description. In the preview, ↑/↓, Page Up/Page Down, Home/End and the mouse wheel scroll; Esc or `p` returns without changing answers or drafts. While typing a custom answer, `p` is ordinary text. |
| Space | Toggle a multiple-choice option. On an existing custom answer, remove it. |
| Enter | Choose the highlighted answer, confirm checked choices, or open the text field. Enter in the field saves and advances. |
| Tab / Shift+Tab or → / ← | Switch tabs. Backspace goes to the previous tab. |
| `u` | Undo the last selection or edit, even across tabs. |
| Esc | Discard an open text edit, otherwise cancel the whole call. |

Pi's selection keybindings apply. In fullscreen mode you can also click choices, descriptions and tabs, or scroll with the mouse wheel. On review, select an answer to edit it or **Send answers** to finish. An incomplete batch prompts you to fill in the missing answers instead. Previews are local UI only: they use no extra model calls and do not change the tool schema or result format.

## Results

The model receives a short text summary, capped at 50,000 bytes or 1,999 lines plus a truncation notice. `details` and `structuredContent` contain `status` and the full `answers` array in question order. Each answer has `id`, `question`, `selected` (listed labels in display order), and `custom` (text or `null`). Missing, blank or repeated IDs get a positional key such as `q2`, with a numeric suffix if needed to avoid collisions. Submitted answers become part of the Pi session; don't enter secrets.

- `answered`: all questions have answers.
- `cancelled`: Esc or an aborted turn discarded the answers and drafts.
- `unanswered`: print, JSON, RPC or another host without a live Pi TUI. The tool returns the questions and options as plain text instead of waiting for input.

The tool runs sequentially and is not registered in Pi workers (`PI_AGENT_ROLE=worker`).

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
