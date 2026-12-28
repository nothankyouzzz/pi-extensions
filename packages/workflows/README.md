# @nothankyouzzz/pi-workflows

Three independent [Pi skills](https://pi.dev/docs/skills). No extension, required plugin, build step or runtime dependency.

```sh
# From the repository root
pi install ./packages/workflows
```

Run `/reload` in an existing session. The skills can be selected by their descriptions, or explicitly:

- `/skill:verify Check whether the preview stays still while scrolling` — test the behavior in the real application and report reload or restart guidance for Pi changes.
- `/skill:review-change Check provider compatibility` — review only relevant risks. Work solo unless the user explicitly requests delegation.
- `/skill:simplify Review the boundary between the transport and UI` — simplify implementation without changing behavior or rewriting unrelated code.

The instructions are loaded on demand. Enabling this package doesn't run checks or start agents. Running a skill is a normal model prompt. If you need only one skill, select it in `pi config`.

For parallel work, [pi-swarm](../swarm) owns `/skill:batch`. It is not required by any of these workflows. When migrating from the repository's former top-level `skills/` directory, remove that path from Pi's `skills` settings.

[MIT + No Capture (MITNC-1.1)](../../LICENSE) · source available, not OSI open source.
