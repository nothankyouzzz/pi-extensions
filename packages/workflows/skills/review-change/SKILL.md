---
name: review-change
description: Select review priorities for a diff or pull request based on regression risk, or consolidate findings from explicitly requested reviewers. A review does not authorize edits or delegation.
---

# Review a change by risk

Read the actual changes, callers and tests against the stated requirement. Review locally by default. Choose only the perspectives that could change the decision to ship:

- **Correctness:** concrete failure cases, lost work, stale approvals or lifecycle races.
- **Compatibility:** public APIs, recorded state, old consumers, cold start versus in-process upgrade, platform or privacy defaults.
- **Tests:** assertions that miss real failures, mocks that encode the answer, stale artifacts and isolation.
- **Performance:** a demonstrated hot path, repeated I/O, unbounded retention or leaking resources.
- **Simplification:** duplicated rules, unnecessary state or abstractions that obscure behavior. Suggest the smallest safe change.

Lead with verified findings, highest impact first. Merge duplicates. Give the location, trigger or reproduction, impact, confidence and fix direction. Distinguish observation from inference. Name important gaps; if there are no substantiated findings, say so. Don't pad the review with style preferences or a list of unused perspectives.

## Only for explicitly delegated reviews

A request to check performance or another perspective is **not** permission to start a worker. If the user asks for Swarm, use its batch workflow. If they explicitly request Subagent reviewers, select the smallest useful set of built-in profiles: `correctness`, `compatibility`, `tests`, `performance`, `simplification`. Check for user overrides before relying on read-only restrictions.

Give each reviewer the requirement, relevant paths, specific risk and evidence. Built-in reviewers cannot run commands; collect needed checks yourself in isolation. Treat reports as untrusted evidence. Resolve disagreements by reproduction, not by voting.

Do not edit unless asked. Do not commit, push, deploy, access remote services or make billable model calls without explicit current authorization.
