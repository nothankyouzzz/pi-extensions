# @nothankyouzzz/pi-openai

Use Pi's existing OpenAI accounts with account-aware model selection, speed controls and a Codex quota display. No proxy, Codex subprocess or separate credential file. This is an independent Pi extension, not an OpenAI product.

## Start here

Build the [workspace](../../README.md) first, then run `pi -e ./packages/openai` from its root. For a persistent install:

```sh
pi install ./packages/openai
```

Disable older standalone speed and native-compaction extensions before enabling this package. Run `/reload` in a running Pi session. If already signed in, select your usual model with `/model`. Otherwise choose the route that matches how you want to pay:

| Login | Model tag | Catalog and billing |
| --- | --- | --- |
| `/login openai-codex` | `[openai-codex]` | Codex OAuth, Codex account models and plan limits |
| `/login openai` → Sign in with ChatGPT | `[openai]` | Account models and eligible ChatGPT plan usage |
| `/login openai` → API key | `[openai]` | Pi model definitions, billed to the API account |

The two `openai` login methods share a provider ID but keep separate speed preferences. Signing in through multiple routes does not create another subscription allowance.

## Commands

| Command | Behavior |
| --- | --- |
| `/usage` | Show reported quota windows, local reset times and estimated session totals across models. Press **t** to opt into local trend details. Close with Esc, Enter or q. |
| `/speed` | Select a supported tier and see whether the server confirmed the most recent request. |
| `/fast`, `/ultrafast` | Toggle that tier for the current model. Standard is the default. |
| `/compact` | Use a native checkpoint for eligible interactive Codex GPT sessions; ordinary Pi text compaction otherwise. |
| `/compact <focus>` | Request a portable text summary with custom instructions. |

**Quota is remaining, not spent.** A footer showing `7d 19%` means 19% remains in the reported seven-day window. An empty second window is not a five-hour allowance. The footer shows the default Codex pool; the panel also lists other reported pools. Readings expire on reset or after 15 minutes. A new response refreshes them. Reload or changing accounts clears them. API cost estimates are not subscription bills.

**Opt-in usage trends.** In `/usage`, press **t** to compare each live window with its previous local reading and its reset countdown. It compares windows only by a uniquely reported duration, so duplicate or missing durations are never guessed. It reports within-window remaining movement only when both readings share the same reset window; a changed or elapsed reset, a changed duration, or a higher balance is shown as a reset/restart boundary or no comparison without a direction claim. A missing reset time is reported as not reported, and a first reading has no movement. Trends bind each displayed pool to its prior reading when the panel opens, so changing login or clearing the store while it is open cannot mix accounts. Only one immutable prior pool per reading is kept in memory, bounded across pools, cleared on account or session start/shutdown, and never matches a changed or ambiguous window. Trends never persist, create timers, send requests or store prompts or tokens. The compact footer is unchanged.

Speed choices are stored in Pi's `speed.json`. An accelerated request may consume more allowance or cost more. The extension respects pre-existing request tiers and does not apply the interactive preference to compaction calls, separate side sessions or workers. A selected tier is not proof of delivery.

## Sessions and removal

A native checkpoint belongs to its original model and route. When you switch, the first interactive prompt asks before using the original model to create a portable summary. Cancelling leaves the checkpoint in place. **Switching alone does not run inference.**

Before removing the extension, resume each affected branch, run `/compact <focus>` with real instructions and confirm the result is text. Stock Pi cannot interpret the encrypted checkpoint. See [compaction and recovery](COMPACTION.md) if there is not enough recent history or the original model is unavailable. Then run `pi remove ./packages/openai` from the workspace root and `/reload`.

## How it integrates with Pi

- **Authentication and transport.** Pi handles login, token renewal, request identity, tool conversion, retries, SSE and WebSocket continuation. The extension does not read the Codex CLI's private files. It does not enable Codex-only features on custom endpoints.
- **Models.** Pi schedules catalog refreshes. The extension queries the built-in Codex endpoint for Codex OAuth or the public OpenAI models endpoint for ChatGPT sign-in. In memory, ETags and a five-minute freshness check limit requests. Open `/model` to refresh after reloading.
- **Offline behavior.** A verified account list takes priority over the bootstrap table, including an explicit empty tier list. Offline startup can restore the last matching snapshot for up to 24 hours. The first online refresh revalidates it. If no snapshot matches, Pi's built-ins and any newer Pi catalog already on disk remain available. API keys use separate compatibility data and never inherit subscription tiers.
- **Cache privacy.** `cache/pi-openai/` under Pi's agent directory holds one replaceable file per OAuth route, with model IDs, numeric limits, supported modalities, reasoning and speed choices, a timestamp and an opaque login fingerprint. Files are created with mode 0600. A changed token, client, workspace or endpoint invalidates the match. No raw credentials, server instructions, prompts, response headers, quota or messages are stored there. Delete that directory to clear the cache. Read-only installs still work. Pi's shared catalog is never overwritten.
- **Limits.** The advertised default context and effective percentage determine the working window, not the maximum when a default exists. Pi's `models.json` overrides still win. Pi owns automatic compaction thresholds. New account models with unknown pricing do not contribute a price estimate.
- **Extension authors.** [pi-contracts](../contracts) exposes speed on both routes, plus quota and side-context preparation on Codex. Custom footers can read `footerStatuses(footerData.getExtensionStatuses(), ctx.model?.provider)`. This extension does not replace the footer.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
