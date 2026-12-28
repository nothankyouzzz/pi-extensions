# @nothankyouzzz/pi-settings

One searchable menu for installed extensions. Install from the [workspace](../../README.md) with `pi install ./packages/settings` after building, then run `/reload` when idle. Pi's built-in `/settings` is unchanged. No model tools, network calls or automatic registration of other packages.

## Using the menu

- **/prefs** opens all available settings in the interactive coordinator. **Tab / Shift+Tab** or **← / →** switches categories. Type to filter by extension or setting name. Esc clears the query, then closes the menu.
- **↑ / ↓** selects a setting. **Enter** opens choices (✓ marks the current value) or an editor. Escape cancels. **Ctrl+R** restores the selected setting's default, not the entire profile. The same confirmation rules apply to resets.
- Choose a category directly, or jump to a provider with e.g. `/prefs metrics`, `/prefs statusline` or `/prefs tasks`. Only loaded providers appear. An empty installation reports that no providers are available.
- Changes take effect in the owning extension. Existing commands remain available. Running workers keep their model, effort and workspace. No settings are written just by browsing.

| Category | Examples |
| --- | --- |
| `/prefs context` | Pressure warnings, checkpoint prompts and restore, proactive compaction policy, resume hints and delay, temporary tool access |
| `/prefs workers` | Shared model, reasoning level and workspace, worker completion notices, Swarm report previews, Tasks archive and starting filter |
| `/prefs notifications` | Desktop registration, focus filtering, private banners, terminal bell, waiting, errors and completion |
| `/prefs ui` | Statusline presets and editor, performance recording and refresh interval, quota trends, patch outline, attachment previews |
| `/prefs shortcuts` | Search and rebind extension shortcuts, inspect built-in keys, check WezTerm conflicts |

## Shortcuts

In `/prefs shortcuts`, type an action, panel name, or chord such as `Alt+I`. Editable rows come first. Use Enter to choose an Alt letter or F1–F12 and Ctrl+R to restore the default. The other rows are a reference for common panel controls and Pi's resolved built-in bindings. Edit native bindings in Pi's `keybindings.json`, not here. See `/hotkeys` for the main editor and other registered extensions.

| Focus | Defaults | Activation |
| --- | --- | --- |
| Main editor | Alt+X text actions, Alt+I image review, Alt+S stash/restore | After an idle `/reload` |
| BTW | Alt+M hide, Alt+C copy, Alt+I insert | Next open |
| History | Alt+A ask, Alt+C copy, Alt+I quote | Next open |
| Drafts | Alt+I insert, Alt+D remove | Next open |
| Sessions | Alt+S switch | Next open |

Each provider stores overrides in `keys-<provider>.json` in the Pi agent directory. The menu rejects collisions in the same focus scope and checks relevant active Pi bindings. Reuse across independent panels is intentional. Pending editor changes show the previous active key. Never reload while a task, temporary conversation or worker needs to survive.

When running under WezTerm, choose **Check WezTerm bindings** to compare against the default terminal key table. This requires a trusted project and confirmation before running `wezterm show-keys --lua` with a timeout. WezTerm loads its own configuration; Pi does not execute the generated Lua or save the output. The comparison lasts for this menu only. It recognizes ordinary Alt letters and function keys, not every platform mapping, conditional callback or modal table. The terminal takes precedence. For instance, an Alt+H pane binding can swallow the key even when there is no pane to the left. Other terminals and arbitrary third-party extension shortcuts are not automatically inspected.

## Scope and consent

Profile defaults live under Pi's agent directory, not in the project. Existing `metrics.json`, `statusline.json`, `workers.json` and `activity.json` retain their owners. Simple choices live in small files named after their providers (notification filters use `notifications.json`). Use commands or the menu for live changes; after manual file edits, reload. A malformed file is not silently replaced.

**Compaction:** Off disables agent requests; Ask (default) confirms each request. Session authorizes proactive compaction for this runtime, model and branch, returning the saved policy to Ask. Always persists explicit approval across restarts and models in this profile. These modes never change Pi’s own auto-compaction. See [Context](../context) for idle and checkpoint safeguards and one-shot approval.

**Temporary access:** Enabling project-session search or memory proposals requires a separate confirmation. This is not a permanent tool grant. Since Pi can restore a tool selection from the transcript, the extension records a branch marker containing only the tool's name to **revoke** temporary access on reload, branch changes or resume. An inactive registration can remain visible in Doctor. Memory proposals still require human review. Job approvals, goal continuations, rewind capture, live workers and project permission rules are not reusable preferences.

## Extension authors

Use `offerSettings` from the stable `@nothankyouzzz/pi-kit/extension` entry. The protocol is typed in `@nothankyouzzz/pi-contracts/settings`. A provider answers local discovery requests and returns fresh rows; the menu never reads or edits a provider's files directly. Each ID must be unique. Two extensions may offer the same shared provider (e.g. workers); the first one wins.

```ts
const prefs = choices("example", { summary: onOff });
offerSettings(pi, { id: "example", category: "ui", items: () => [
  prefs.item("summary", "Show summary", "Display a summary on the next request."),
] });
// In the extension's own renderer: prefs.get("summary") === "On"
```

The first choice is the default. Provide a confirmation message for sensitive changes. An asynchronous editor must check its session and permissions again before committing. Panels must also work without this package installed.

[MIT + No Capture (MITNC-1.1)](../../LICENSE). Source available, not OSI open source.
