# Working with the harness

Pi owns the model loop, provider protocol, session tree and Codemode. These extensions add operations to that loop. There is no separate runtime or required bundle.

## Try the new tools

After building the [workspace](README.md#try-an-extension), start a separate local session from the checkout:

```sh
pi --tools +codemode -e ./packages/jobs -e ./packages/artifacts \
   -e ./packages/checks -e ./packages/workspace-tools \
   -e ./packages/permissions -e ./packages/diff -e ./packages/rewind
```

For permanent use, install the three optional extensions from their package directories: `artifacts`, `checks`, `workspace-tools`. `workspace` itself is a library, not a plugin. Check `/doctor /artifacts /checks verify workspace__read` after enabling them. Reload only after work settles: reload stops jobs and workers and clears volatile results, drafts, captures and temporary grants.

## One workflow

1. In a trusted checkout, `/rewind on` opts into local edit capture. Never enable it in a tree containing sensitive material in ordinary text files.
2. In Codemode, `await api("workspace")` describes the [versioned batch tools](packages/workspace-tools). Read the files once, preview the prepared replacements, and apply with the same versions. A preflight error writes nothing. A write failure can require manual recovery; there is no cross-file atomic rename.
3. `/diff request` reviews the last request with recorded edits, across turns. `change_summary({scope:"request"})` exposes observed records, not a guarantee of authorship. `/diff working` is still the actual Git view. Shell and independent worker changes cannot be attributed from those snapshots.
4. Run `verify({checks:[{name:"types",command:"pnpm check"},{name:"tests",command:"pnpm test"}]})`. Use a separate check per exit code. `/checks` revalidates the last batch against current inputs. Unavailable or stale results never pass. This does not approve any Goal action.
5. For large logs, use `tools.artifacts.search({id,query:"FAIL"})` then `tools.artifacts.read({id,offset})`. Artifacts are bounded, memory-only and may be partial. Explicitly returned excerpts still become ordinary session data.

## Model surface

- Primary tools stay direct. With Codemode selected, the secondary tools below are callable through scripts, not declared individually to the model. Without Codemode they work directly. Pi's separate Codemode-only setting still takes precedence.
- `await api("workers")` discovers the original private Subagent and public Swarm operations together. Names and access rules are unchanged. Use `tools.manage_subagents({action:"list"})` for private children and `tools.swarm({action:"status"})` for the shared team. Do not start workers without explicit delegation.
- `await api("activity_list", "pi_diagnostics", "goal_report")` inspects other secondary tools. Only installed and selected tools are available. A diagnostics entry can be active without a direct declaration.
- With [Workspace Tools](packages/workspace-tools), start a script with `// @helpers` (after the optional `// @options:` line) for `fs.readMany`, `shell` and `parallel`. They call Pi tools, not a second file or shell backend.
- Data tools return concise `content` for direct use, `structuredContent` matching `outputSchema` for scripts, and separate rendering `details`. Existing scripts that parsed text should instead read the returned object. Do not parse a rendered status line. Check truncation and pagination flags.
- The compact surface uses `prepareLoadout`, not dynamic activation or globally callable deferred grants. Disabling a tool removes its script access. The same Pi call hooks run for nested calls. `/plan` restricts both declarations and execution. Shared readers, including `context_stats`, stay directly declared in both regular and Plan runs with Codemode `on`.

## Ownership and limits

| Owner | State and lifetime |
| --- | --- |
| Tasks | One named plan, replayed from the current branch's session entries. |
| Jobs | Live processes, bounded log rings, waits and exit codes. Pending receipts outlive log eviction, not a branch switch. Reading a finished result consumes its receipt. |
| Workers | IPC and worker lifetimes. Private conversations and public boards remain separate. |
| Artifacts | Bounded job streams, Bash output and requested Git patch pages. A source must still be active and permitted. No generalized capture of arbitrary MCP results. |
| Rewind | Opt-in before/after text and identity checks. No shell interception, synthetic commits or automatic deletion. |
| Checks | Last standalone batch. Goal retains its own user-approved evidence. Both use a pure verdict computed from the execution record and the current workspace. |

Kit provides scoped helpers, not global state. Its inbox combines results at Pi turn boundaries; workers can wake an authorized coordinator, ordinary jobs wait for the next prompt when idle. These are custom messages, never a second fabricated tool result. Contracts describe optional local services. Activity carries display metadata only. Permissions cover known tool capabilities, not OS-level isolation. Doctor remains independent of shared libraries.
