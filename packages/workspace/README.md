# @nothankyouzzz/pi-workspace

Shared library, not a Pi extension. `@nothankyouzzz/pi-workspace/extension` exports the reloadable TypeScript implementation. The root entry provides the compiled library.

- `files.ts`: trusted-root path bounds, sensitive-path heuristics, regular single-link file reads, guarded replacements and private backup copies.
- `patch.ts`: versioned reads, exact-match preflight and per-file commits with conditional recovery.
- `checks.ts`: evaluate execution facts against a current stamp. The verdict is a projection; neither the original exit nor the before/after stamps are overwritten by a review.
- `fingerprint.ts`: Git checkout, index and content fingerprints used by Goal and Checks. Requires a committed checkout, at most 10,000 files and 64 MiB. Ignores untracked ignored files. Refuses unsupported file types.

Callers own permissions, cancellation, workspace selection, capture lifetime and UI. These helpers are not a sandbox and do not provide a multi-file filesystem transaction.

See the [workspace guide](../../README.md) for installation and development.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
