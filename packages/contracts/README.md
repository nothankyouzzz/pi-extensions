# @nothankyouzzz/pi-contracts

Optional interfaces for Pi providers, side conversations and custom footers. **This is a library, not a Pi extension.** It registers no hooks, starts no services and has no runtime dependencies. Tested on Pi 1.12.0.

## Read a provider capability

```ts
import { providerCapabilities } from "@nothankyouzzz/pi-contracts";

const model = ctx.model;
if (model) {
  const api = providerCapabilities(ctx.modelRegistry, model.provider);
  const pools = api?.getUsage?.(model);
  const speed = api?.getSpeed?.(model);
}
```

Look up capabilities at the point of use. Pi can wrap a provider for model overrides, so the helper requests the original registered instance. Do not retain providers or session contexts across reloads. Independent package copies share the key `Symbol.for("pi.provider.capabilities.v1")`, not a global registry.

- `getUsage(model)` returns detached quota pools. Percentages mean **remaining**. Window lengths are minutes; update and reset timestamps are Unix milliseconds. Check age and reset time before displaying a reading. Missing data is not a full allowance.
- `getSpeed(model)` describes the selected and available UI tiers, plus optional delivery status. Selecting a tier does not prove that the server used it.
- These synchronous readers must not perform I/O, change preferences or start paid work.

## Prepare a side conversation

Call `prepareSideContext(ctx.modelRegistry, model, ctx.sessionManager.buildSessionProjection())` once when opening a side thread. Use the returned `messages` for its visible transcript and pass its `onPayload` hook to **each** independent request. If preparation throws, stop the request and show the error. Never send a placeholder as a replacement for the missing context.

For a managed compaction, only `entry.details.nativeCompact.provider` is public. The owning provider validates its private data, the chosen model and the final dispatch route. Its `prepareSideContext(entry, model)` returns a callback pinned to that checkpoint, returns undefined for plain summaries, or throws for incompatible state. It must not issue a model request.

## Register a provider

```ts
import { capabilities, type CapableProvider } from "@nothankyouzzz/pi-contracts";

const provider: CapableProvider = {
  ...base,
  [capabilities]: { getUsage, getSpeed, prepareSideContext },
};
pi.registerProvider(provider);
pi.on("session_shutdown", (_, ctx) => {
  if (ctx.modelRegistry.getRegisteredNativeProvider(provider.id) === provider) {
    pi.unregisterProvider(provider.id);
  }
});
```

All three methods are optional. Unregister only your own instance: Pi can retain the model runtime when the extension list changes.

## Compose a footer

Create a `statusPublisher("usage")` or `statusPublisher("speed")` once per publisher. Call it with `(ctx, model.provider, text)` to update or `(ctx, undefined)` to clear. A footer calls `footerStatuses(footerData.getExtensionStatuses(), ctx.model?.provider)` for the active values and unrelated entries. No provider-name list or polling is needed.

For a user-placeable footer component, publish a **single display value** rather than a widget. This uses Pi's `setStatus("statusline:<id>", text)` and keeps the text visible even with the native footer:

```ts
import { statusline } from "@nothankyouzzz/pi-contracts/statusline";

statusline.publish(ctx, "git-changes", "+10 -2");
statusline.publish(ctx, "git-changes"); // clear only this component
```

Use a unique lower-case name (letters, digits, dot, underscore or dash, starts with a letter, up to 64 characters). Avoid built-in component names. `statusline.read(other)` separates components from ordinary notices after calling `footerStatuses`. This is a shared UI namespace, not a way to send private data.

From `@nothankyouzzz/pi-contracts/preferences`, `readPreferencesFile(path)` returns parsed JSON, or undefined for a missing file. `writePreferencesFile(path, value)` atomically replaces a small JSON document. Both are synchronous and throw on errors; validate your own schema and use them only at startup or on explicit commands.

Worker launchers set `PI_AGENT_ROLE=worker`. The `isWorker()` helper also recognizes legacy subagent and swarm launches. This is a UI and cost-policy hint, not an authorization check.

## Optional host integrations

The type-only `HarnessServices` map covers optional artifact capture, source lookup, job permission checks, explicit job-watch outcomes, batch change records and bounded review. Use Kit's reloadable `offer` and `service` adapters. Resolve each service at use time. Never send payloads directly over the discovery channel.

- `/activity` exports `publishActivity`, `watchActivity`, `offerActivityPanel` and `findActivityPanel`. Send short, non-sensitive display metadata only. An activity event never starts a model turn. The reloadable Kit adapters `offerActivitySnapshot`/`replayActivity` use the typed snapshot protocol for leaf-scoped display replay after tree navigation. Use `offerWork`/`queryWork` for live busy decisions, not a dashboard cache. An absent service returns `undefined` so older event-only publishers still work.
- `/side` offers a question editor through Pi's event bus; `askSideQuestion` returns false when no editor is available. Handing off a draft is not submission.
- `/checks` offers a session-local runner for explicitly approved workspace checks. Jobs owns consent and process cleanup; Goal owns its approved evidence. Standalone Checks and Goal use the same pure workspace evaluator. Discovery does not broadcast command text or logs. `offerJobPermission` and `jobPermission` share the existing `pi.job-permission.v1` protocol between Permissions and the loop scheduler. The optional second argument `job_status` checks whether automatic results may include output.
- `/tasks` lets the session owner expose list/claim/complete operations. The host resolves task names once via `access.share(names)`, scopes each access to stable internal identities and derives the actor from worker IPC. Session or branch changes revoke handles.

These are coordination conventions between trusted local extensions, not authorization or isolation from other installed code.

## License

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source. Section 2 defines the conduct-based exclusions and exceptions. The complete terms are included in the package.
