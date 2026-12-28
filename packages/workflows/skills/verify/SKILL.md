---
name: verify
description: Verify behavior in the real application, including regressions and upgrades. Use when asked to reproduce or validate a change, and when delivering Pi extension changes that need reload or restart advice.
---

# Verify behavior

Start with the original requirement. State the observable result, who should see it and how to distinguish a real fix from a cached result or a mock.

- Exercise the actual entry point. For a bug, reproduce it first, then repeat with the same inputs and versions after the fix. For a library use its public API. Test relevant error paths, CLI output and exit status, UI state and leftover data.
- Use isolated temporary projects, profiles and sessions with fixtures and fake credentials. Rebuild artifacts used at runtime. For packaging, upgrades or persistence, check both clean and existing state, including preservation, migration and failure.
- Keep package checks and unit tests as supporting evidence. Distinguish what you observed, inferred and could not test. Report the commands, relevant versions, outcomes and evidence locations, not raw logs.

## Pi extensions

Read the target checkout's `AGENTS.md` even when Pi was started elsewhere. Test the changed package in Pi, not just a component or loader. To test a warm upgrade, start the prior version, exercise it, change the code in the same isolated checkout, then use `/reload` in that process. Check registrations **and** behavior, including the next request or dialog when relevant. If installed, `/doctor /history context_search /metrics` checks example registrations, not whether the handlers work. Do not recommend reloading a busy session.

End with activation advice: no action for tests/docs; `/reload` for compatible source or skill changes; recommend restarting for export, dependency or shared API changes unless that exact upgrade passed; require a restart for a changed runtime or known incompatible cache. Mention state that would be lost and how to resume the intended session.

## Independent verification

Only delegate if explicitly requested. With Subagent, check the effective `verifier` profile first: the built-in is read-only, but a user profile may override it. Give the original criteria, changed paths and independent evidence, not just your conclusion. The parent runs shell checks in isolation; supply command, cwd, exit status, versions and relevant results to the same verifier. Report a confirmed failure rather than retrying it until it passes.

Never expose secrets, modify real user state for a test, or present simulated evidence as observed. Do not commit, push, deploy, install from remote sources, contact external services or run billable models without explicit current authorization. Clean up temporary artifacts.
