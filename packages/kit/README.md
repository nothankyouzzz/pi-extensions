# @nothankyouzzz/pi-kit

Building blocks for Pi extensions, not another extension. No required setup, services or global store. The compiled entry points work independently. Pi 1.12 supplies its own TUI and the active theme; the kit does not bundle a second copy.

- `@nothankyouzzz/pi-kit/ui` — `showReport` for read-only overlays, or `panel`, `cell`, `pair`, `table`, `tabs`, `meter`, `relativeBar`, `singleLine`, `plainLine`, `viewport`, `navigation` and `navStep` for interactive components. Widths use visible terminal columns. `singleLine` retains SGR styling; `plainLine` removes it. Use Pi's Input for editing; do **not** run list shortcuts on its keystrokes.
- `@nothankyouzzz/pi-kit/format` — compact `tokens(count)`, `duration(ms)`, `money(cost, precision?)` strings and home-relative `shortPath(dir)` labels.
- `@nothankyouzzz/pi-kit/usage` — `summarizeUsage(entries)` totals billed tokens and costs for the supplied session entries. Input includes cache reads and writes. Session cache hit percentage uses the entire selection, latest hit percentage only the last assistant request. Neither is the model's current context size. Use `ctx.getContextUsage()` for that.
- `@nothankyouzzz/pi-kit/visible` — `visibleText(message)` projects only user and assistant text, excluding tool calls, results, thinking, signatures and images. History and selected worker context use the same rule.

Inside Pi, import UI, message and command helpers from the stable TypeScript entry `@nothankyouzzz/pi-kit/extension`. Its relative imports are refreshed by Pi. Do not rely on newly introduced package export paths in an extension entry graph: a long-running process can retain the previous `package.json` export map across `/reload`, preventing the whole extension from registering. The focused `/extension/*` aliases remain available to existing consumers. Pure number formatting and usage helpers can use the established compiled paths above.

`redactedLine(text)` from `/extension` produces a single display line with terminal controls and common credential patterns filtered. Bound the text first. It cannot guarantee that arbitrary inputs contain no secrets.

Use `quitPanel(data)` for **q** or Ctrl+C only outside text fields. Let Esc back out of nested previews first. Use `sessionGuard(pi, close)` to capture a stable scope around asynchronous UI; recheck `current()` and `signal?.aborted` before showing results or changing state.

```ts
import { money } from "@nothankyouzzz/pi-kit/format";
import { showReport } from "@nothankyouzzz/pi-kit/extension";
import { summarizeUsage } from "@nothankyouzzz/pi-kit/usage";

const { input, cost } = summarizeUsage(ctx.sessionManager.getEntries());
await showReport(ctx, {
  width: 60,
  title: () => "Session",
  rows: () => ["Input " + input, "Estimated cost " + money(cost)],
});
```

Use `pair(left, right, width)` to keep a right-aligned value even when its label clips. For optional hints pass a fourth argument, the minimum width to leave for the label before dropping the hint. `relativeBar(theme, color, value, peak, width)` compares a value to a group peak; `meter(fraction, width)` shows absolute utilization.

A report retains its rows while scrolling. Return `{ rows, headers, anchors }` instead of a string array to pin table headers and keep the first visible record in place when toggling details. Each header has a zero-based `index` and exclusive section `end`; `anchors` lists the first row of each record.

Pass a `revision` function returning an immutable data identity for changing data. A width, theme or action change also invalidates the rows. A report never subscribes to Pi events or starts a timer. The caller owns refreshes and expensive computations.

Use `showError(ctx, { title, summary, recovery, error })` from `/extension` for user-invoked failures. Enter expands details; **c** copies them explicitly. Common credentials and terminal controls are filtered on a display copy, not the original error. Redaction is best effort; never pass request bodies, environments or secrets. Background events should not open a modal.

This package provides implementations. [pi-contracts](../contracts) owns the protocol between independent extensions, not their UI. From the [source checkout](../../README.md), run `pnpm build` first.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
