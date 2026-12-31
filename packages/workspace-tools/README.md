# @nothankyouzzz/pi-workspace-tools

## Optional Codemode helpers

On the host, start a script with `// @helpers` alone on its own line, immediately after the optional `// @options: {...}` line. The extension adds these functions only to that execution in Pi's QuickJS sandbox. No stored functions, `eval`, extra tool declarations or new permissions are needed. Unmarked scripts are unchanged.

```js
// @helpers
const files = await fs.readMany(["src/index.ts", { path: "src/model.ts", limit: 80 }])
return files.filter(f => !f.ok || f.content.includes("Task"))
```

```js
// @helpers
return await parallel({
  types: () => shell("pnpm check"),
  tests: () => shell("pnpm test")
})
```

- `fs.readMany` accepts paths or `read` inputs. Returns one `{path, ok, content}` or `{path, ok: false, error}` per input in order, even for repeated paths. This is ordinary text inspection: Pi's read limits and truncation notices apply. Use `tools.read` with `image()` for images, and the versioned API below for edits.
- `shell(command, timeout?)` returns the output string. It throws for a nonzero exit or truncated output; the error's `result` keeps the Bash payload. Use `tools.bash` directly to inspect unchecked output.
- `parallel` takes named functions, not already-started promises. Each result is `{ok:true, value}` or `{ok:false, error, value?}`. A failed Bash payload or MCP `isError` result is retained in `value`. A lone `exit_code` or `isError` field on application data does not mark the task failed. Check application-specific verdicts such as `verify.passed` separately. Use `verify` for tracked checks.
- Each batch runs up to four callbacks at once. Only batch independent work. The normal tool selection, validation and permission hooks still apply; successful calls are not rolled back if another call fails.

## Versioned workspace tools

In a trusted project use `workspace__read` and `workspace__edit` directly or the following Codemode calls. No writes occur on a dry run.

```js
const { files } = await tools.workspace.read({ paths: ["a.ts", "b.ts"] })
const patches = files.map(({ path, version }) => ({
  path, version, edits: [{ oldText: "oldName", newText: "newName" }]
}))
return await tools.workspace.edit({ files: patches, dryRun: true })
```

Omit `dryRun` to apply the same verified edits. All matches refer to each original file. Each replacement must be unique, exact and non-overlapping. Every file is checked before writing. A version is bound to the identity, mode and contents of the actual file. Read again after an intervening edit or rollback.

Only existing regular, single-link, non-sensitive UTF-8 files inside the current workspace are eligible. Limits: 20 targets, 100 edits per file, 256 KiB per file, 1 MiB per batch. Do not use for secrets: path filtering cannot inspect contents. Script results contain full bounded inputs, while direct text and preview diffs are clipped for display.

Requires active `read` and, to edit, `edit`. The suite's Permissions filters apply to these capabilities and the batch tool names. Other tool-specific extensions must handle these names separately. With `/rewind on`, successful writes join the capture book. Writes use same-directory replacement and preserve ordinary permission bits, not ownership, ACLs or xattrs. There is no cross-file atomic rename or global lock. A later failure attempts to restore only unchanged replacements in the same trusted scope; inspect any paths reported as not restored.

See the [workspace guide](../../README.md) for installation and development.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
