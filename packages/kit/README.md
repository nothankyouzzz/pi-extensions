# @nothankyouzzz/pi-kit

Building blocks for Pi extensions, not another extension. No required setup, services or global store. The three entry points work independently. Pi 1.12 supplies its own TUI and the active theme; the kit does not bundle a second copy.

- `@nothankyouzzz/pi-kit/ui` — `showReport` for read-only overlays, or `panel`, `cell`, `table`, `tabs`, `meter`, `singleLine`, `viewport` and `navigation` for interactive components. Widths use visible terminal columns. Use Pi's Input for editing; do **not** run list shortcuts on its keystrokes.
- `@nothankyouzzz/pi-kit/format` — compact `tokens(count)`, `duration(ms)`, `money(cost, precision?)` strings.
- `@nothankyouzzz/pi-kit/usage` — `summarizeUsage(entries)` totals billed tokens and costs for the supplied session entries. Input includes cache reads and writes. Session cache hit percentage uses the entire selection, latest hit percentage only the last assistant request. Neither is the model's current context size. Use `ctx.getContextUsage()` for that.

```ts
import { showReport } from "@nothankyouzzz/pi-kit/ui";
import { money } from "@nothankyouzzz/pi-kit/format";
import { summarizeUsage } from "@nothankyouzzz/pi-kit/usage";

const { input, cost } = summarizeUsage(ctx.sessionManager.getEntries());
await showReport(ctx, {
  width: 60,
  title: () => "Session",
  rows: () => ["Input " + input, "Estimated cost " + money(cost)],
});
```

A report retains its rows while scrolling. Pass a `revision` function returning an immutable data identity for changing data. A width, theme or action change also invalidates the rows. A report never subscribes to Pi events or starts a timer. The caller owns refreshes and expensive computations.

This package provides implementations. [pi-contracts](../contracts) owns the protocol between independent extensions, not their UI. From the [source checkout](../../README.md), run `pnpm build` first.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
