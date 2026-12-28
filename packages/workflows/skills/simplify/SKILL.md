---
name: simplify
description: Simplify or refactor code while preserving behavior. Use for requests to reduce complexity, duplication or maintenance cost, not general defect reviews.
---

# Simplify with care

Reduce what a maintainer must hold in their head. Do not optimize line count, add abstraction for its own sake or turn a review into a rewrite.

## Pick lenses by risk

Start from the behavior that must survive. Review only the relevant risks:

- **Behavior and contracts:** inputs, outputs, errors, ordering, public APIs, on-disk state and compatibility. Always relevant when behavior must not change.
- **Boundaries and state:** ownership, hidden coupling, duplicated rules, lifecycle and resource cleanup, needless layers or configuration.
- **Tests and evidence:** whether meaningful tests cover the risky behavior, and whether proposed changes are observable.
- **Readability and API:** names, control flow, error handling, types and the smallest interface that solves the problem.
- **Operational risk:** performance, security, privacy, environment assumptions and failure handling when the change touches them.

Explain the risk and trade-off that motivated the refactor, not a checklist of skipped categories.

## Make the smallest worthwhile change

- Read the affected code and its callers before proposing anything. Check whether the current implementation is already the simplest one that fits the constraints; leaving it alone is a valid result.
- Prefer deleting indirection, dead branches, duplicate rules and speculative configuration over adding abstractions. Fix the root cause locally when that is enough. Preserve public behavior, compatibility and existing error handling unless the user asked to change them.
- Separate findings worth fixing now from optional nits. For each, give the concrete cost or risk and the simpler alternative with file locations. Do not pad a review with style preferences.
- Keep the diff narrow. Do not mix unrelated cleanup, dependency changes, formatting churn or user settings edits into a simplification. Preserve license and attribution notices.
- If the user asked only for review, do not edit. If asked to simplify, make the change, stop when the remaining complexity is justified, and report what you left alone.

## Test the result

Establish a quick baseline before editing with the relevant package checks and tests (for example `pnpm --filter ./packages/<name> check` and `test`). After the change, rerun the same checks and add or update a focused test when behavior is at risk or was uncovered. Test observable behavior rather than private structure. If a behavior cannot be tested automatically, verify it through the real entry point or state what was checked manually. Do not weaken tests to make a refactor pass.

## No unsolicited delegation

Do not start Swarm or Subagent workers, ask other models for a second opinion or run parallel agents unless the user explicitly asked for that. Reviewing locally is faster, cheaper and avoids sending code or history to another provider. When parallel work is explicitly requested, agree on the scope and cost first. These checks do not require a multi-agent extension.

Do not commit, deploy, access remote services or change user settings without explicit approval in the current request.
