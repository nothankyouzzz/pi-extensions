# @nothankyouzzz/pi-statusline

A one- or two-line footer for interactive Pi. It works on its own. No polling, network requests, performance collector or custom session entries.

```text
~/project (main)                         (openai-codex) model · high · fast
24.4%/828k · CH 99.9% · 7d 19%                       ttft 4.18s · 42.8 t/s
```

From the [built workspace](../../README.md), run `pi install ./packages/statusline`, then `/reload`. Remove any other footer replacement first. Tested on Pi 1.12.0 and Node 24. The example includes optional quota and speed from [pi-openai](../openai) and timings from [pi-metrics](../metrics).

## Arrange the footer

Open **`/statusline`**. The preview uses your session and live extension statuses at the column width shown. Each row lists its left and right components in display order. Hidden components appear below the layout. Dimmed names have no live value; select one to see its current status. The footer skips missing values, separators and empty rows without deleting your choices.

The footer uses Pi’s dim foreground, even for values styled by other extensions. Only the context gauge changes color: warning above 70%, error above 90%.

| Key | Action |
| --- | --- |
| ↑ / ↓ or k / j | Select a setting or component in layout order. PgUp / PgDn move by a page. You can also click or use the wheel. |
| ← / → | Change the preset, row count or separator, or reorder a component on its side. |
| Space | Show or hide the selected component. |
| Tab / Shift+Tab | Move between left and right sides of each row. |
| Enter / Esc | Save and enable the preview / cancel without writing. |

The default **Balanced** layout keeps project and model information above usage and performance. **Minimal** fits the directory, branch, model and context on one line. **Performance** puts response timing beside the model, with token totals below.

- `/statusline minimal`, `balanced` or `performance` applies a preset immediately, keeping the separator.
- `/statusline off` restores Pi's native footer. `/statusline on` brings your layout back. Neither affects other extensions. Use `/metrics off` to stop measuring.
- `/statusline reset` restores Balanced and its default separator, keeping saved named layouts. `/statusline reload` rereads the file without reloading extensions.

### Named layouts

Save the active layout and separator under a name, then switch between saved layouts without editing the file by hand. Names are lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit, at most 32 characters.

- `/statusline save <name>` stores the active layout and separator. Existing names are never overwritten; delete the name first.
- `/statusline load <name>` applies a saved layout and enables the footer. Other saved layouts stay untouched.
- `/statusline list` prints saved layout names in sorted order.
- `/statusline delete <name>` removes only that saved layout. The active layout and `enabled` state stay as they are.

Listing, completions, reload and cancelling the editor write nothing to disk. `statusline.json` is only updated by explicit save, load, delete, preset, on/off, reset or editor-save actions. Older files without `layouts` remain valid, including saved disabled state (`"enabled": false`). Invalid saved layouts are reported and never overwritten.

## File format

Preferences live in `statusline.json` in Pi's agent directory (normally `~/.pi/agent`). No file is needed for defaults. The default layout looks like this; `layouts` is optional:

```json
{
  "enabled": true,
  "lines": [
    { "left": ["cwd", "git", "session"], "right": ["provider", "model", "thinking", "speed"] },
    { "left": ["context", "cache", "usage"], "right": ["ttft", "tps"] }
  ],
  "separator": " · ",
  "layouts": {
    "work": {
      "lines": [{ "left": ["git", "model"], "right": ["context", "usage"] }],
      "separator": " | "
    }
  }
}
```

Use one or two rows. Each row has a left and right array; each ID can appear once. With the default separator, branch and provider use compact spacing. Use any short single-line separator for uniform spacing. On narrow screens the footer shortens long paths and drops lower-priority fields before clipping text. Unrelated Pi status notices stay on a separate line.

| IDs | Source |
| --- | --- |
| `cwd`, `git`, `session` | Working directory, current branch and optional session name. |
| `provider`, `model`, `thinking` | Pi's active selection. Provider appears when several are available, thinking on reasoning models. |
| `context`, `cache` | Estimated context usage (unknown after compaction until the next response) and the most recent assistant prompt's cache-read share. |
| `cost`, `input`, `output` | Session totals across all branches and models. Input includes cache reads and writes. |
| `speed`, `quota` | Active provider status slots. `usage` shows quota when available, otherwise nonzero estimated session cost. |
| `ttft`, `tps` | Optional live first-token latency and throughput. [pi-metrics controls the cadence](../metrics#live-display). |
| `subagents`, `swarm` | Optional counts of busy workers. Off in the presets; idle workers leave no placeholder. |
| `tasks`, `jobs`, `goal`, `plan` | Optional status slots for task progress, background jobs, an active goal and plan mode. Off in the presets; inactive slots leave no placeholder. |
| Other IDs | A component published with [pi-contracts](../contracts#compose-a-footer), e.g. `git-changes`. Live components appear in the editor even before you choose a position. |

An invalid document is reported, not overwritten. Fix it and use `/statusline reload`. If replacing a combined metrics/footer extension, remove that extension before loading these packages to avoid duplicate commands and hooks.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. The complete terms are included in the package.
