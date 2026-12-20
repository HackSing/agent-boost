# Agent Fast changelog

## 0.1.1 (unreleased)

- Node 20 can start the CLI. DSH log analysis warns and skips decoding when built-in zstd support is missing.
- Packing builds the runtime bundles. The npm-linked MCP executable starts the server and reports the Agent Fast package name and version. See NOTICE for upstream engine credits.
- Snapshot cache entries now distinguish workspaces, hosts, Orca worktree IDs and byte budgets. Git status includes untracked files. Old entries are ignored.
- Engine preferences and output spills use the Agent Fast cache. Spill limits apply per engine instance. Explicit legacy cache and spill settings remain supported.
- Host adapters check managed files before writing, preserve unrelated SessionStart handlers and refuse changes that could shift indexed Codex trust. Antigravity keeps unrelated plugin files and refuses to replace unrecognized bundles.
