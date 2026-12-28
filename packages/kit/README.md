# @nothankyouzzz/pi-kit

Building blocks for Pi extensions, not another extension. No required setup, services or global store. The three compiled entry points work independently. Pi 1.12 supplies its own TUI and the active theme; the kit does not bundle a second copy.

- `@nothankyouzzz/pi-kit/ui` — `showReport` for read-only overlays, or `panel`, `cell`, `pair`, `table`, `tabs`, `meter`, `relativeBar`, `singleLine`, `plainLine`, `viewport`, `navigation` and `navStep` for interactive components. Widths use visible terminal columns. `singleLine` retains SGR styling; `plainLine` removes it. Use Pi's Input for editing; do **not** run list shortcuts on its keystrokes.
- `@nothankyouzzz/pi-kit/format` — compact `tokens(count)`, `duration(ms)`, `money(cost, precision?)` strings and home-relative `shortPath(dir)` labels.
- `@nothankyouzzz/pi-kit/usage` — `summarizeUsage(entries)` totals billed tokens and costs for the supplied session entries. Input includes cache reads and writes. Session cache hit percentage uses the entire selection, latest hit percentage only the last assistant request. Neither is the model's current context size. Use `ctx.getContextUsage()` for that.

Inside Pi, use the TypeScript entry `@nothankyouzzz/pi-kit/extension` for the same helpers with Pi's loader and `/reload`. Standalone Node consumers should use the compiled paths above.

```ts
import { money, showReport, summarizeUsage } from "@nothankyouzzz/pi-kit/extension";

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

This package provides implementations. [pi-contracts](../contracts) owns the protocol between independent extensions, not their UI. From the [source checkout](../../README.md), run `pnpm build` first.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
