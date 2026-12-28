# Pi extension development

## Keep reload safe

- Treat `/reload` as a new extension instance in the **same process**. Node may retain earlier package export maps and compiled modules. Keep published entry points stable. Within a package, use relative TypeScript imports. Import reloadable Kit helpers from `@nothankyouzzz/pi-kit/extension`, not newly added subpaths. Keep changes across packages backward compatible.
- Keep module evaluation free of running work. Bind resources to their proper lifetime; release subscriptions, timers and pending work on shutdown. A late dialog, read or worker result must not affect a replacement session or branch. Recheck scope and consent after awaits, before acting.
- Decide which state resets on reload, branch changes, session replacement and quit. Preserve only explicitly safe data, bounded and scoped to the same session. Never carry live contexts, callbacks, pending approvals or running commands across runtimes. Do not silently enable persistence or tools.
- Keep Doctor independent of shared workspace code. It must still load when that code fails.

## Verify and hand off

Run focused checks and retain a regression for a demonstrated failure. For loader or shared API changes, test a real in-process upgrade from the previous code in an isolated profile, not just two cold starts. Rebuild compiled dependencies and run `pnpm run pack:all` then `pnpm run smoke` when packaging or entry points change. Check actual behavior after reload; the status line saying “Reloaded” is not proof.

End a delivery with the least disruptive **tested** activation advice and the reason:

- **No action** for documentation/tests alone. **`/reload`** for compatible source, skill, instruction or theme changes.
- **Recommend restarting Pi** after dependency, package resolution or shared API changes unless the exact warm upgrade is verified.
- **Restart required** for Pi/Node runtime replacements or known incompatible cached code. Reopen the intended session (`pi -c` continues the latest in this directory).

Warn about affected in-memory state, jobs and workers **before** recommending reload or restart. Never initiate either in the user's live session.
