# Native Codex compaction

Part of pi-openai for Pi 1.12.0. No extra compaction command or credentials. Run `/reload` after installation.

- Interactive `openai-codex` GPT models on Pi's official ChatGPT route use the Codex V2 protocol for `/compact`, threshold and overflow compaction. Pi decides whether there is enough history and where to keep the recent tail. Other providers and new noninteractive sessions use Pi's ordinary compaction.
- `/compact <focus>` requests a portable text summary. The V2 trigger has no focus field. As with ordinary Pi compaction, Pi can refuse to compact if the entire conversation fits within `keepRecentTokens`.
- Changing the model alone does not call either model. Consent is scoped to the current branch and destination; if either changes during confirmation, try again. A checkpoint belongs to its original route and model ID. Before sending the first interactive prompt on another model, confirm the handoff or cancel. The original model generates a text summary using Pi's summary prompt; the target gets text and the retained tail, not the encrypted item. This costs a Codex request. Noninteractive cross-model handoffs are not automatic.
- Keep this extension installed while resuming native checkpoints. Stock Pi only understands `summary`, not `details.nativeCompact`. Convert to a text summary before migrating a session. If the owner model is unavailable, restore access or use `/tree` to return to a point before compaction. The original messages are still in the session file.

## Protocol and recovery

The [Codex CLI 0.179.0 request](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/compact_remote_v2_attempt.rs) appends `{ "type": "compaction_trigger" }` to Responses input. [The response handler](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/compact_remote_v2.rs) expects one compaction output item and a completed stream. This is not the public API's standalone `/responses/compact` endpoint. Compaction and handoff requests use Pi authentication over SSE, not the Codex CLI's local files. Normal turns keep Pi's configured transport.

Only Pi's prefix goes into the trigger request. The active branch's latest compaction entry stores the encrypted checkpoint. At request time, the extension replaces the exact Pi-generated marker with that checkpoint. The trigger is never replayed. A normal Pi summary supersedes the native entry. Pi reports post-compaction context usage after the next model response, not from the encrypted string length.

Side requests use the provider's v1 `prepareSideContext` capability. Only the owner address (`details.nativeCompact.provider`) is part of the shared session contract. The provider alone interprets the checkpoint, checks both the selected model and the actual outgoing route, and places one item before the first user prompt. Side questions do not mutate history, automatically convert checkpoints or inherit acceleration.

For short tails, Pi refuses another compaction before calling extension hooks. In that case the handoff converts just the checkpoint, substitutes it for the first outgoing turn, and saves a standard Pi compaction entry at `turn_end`. If interrupted before persistence, the old checkpoint remains available. Failed native requests cancel compaction rather than silently summarizing a marker or sending another paid request.

## Offline integration tests

After `pnpm build` at the repository root, run `node --test test/compact.test.ts` from `packages/openai` (Node 24). The suite uses temporary settings, fixture identities and mocked Responses SSE with Pi's actual serializer and session manager. It cannot verify live account eligibility, retention quality or billing.
