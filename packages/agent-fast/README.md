# Agent Boost — `agent-fast`

**Multi-Agent Latency, Token & Worktree Accelerator** — one zero-dependency engine, right-sized for **Orca**, **Google Antigravity**, **Claude Code**, **OpenAI Codex**, **DeepSeek Harness**, and **`pi` / `oh-my-pi`**.

[English](README.md) · [简体中文](README.zh-CN.md) · [Agent Boost Monorepo](https://github.com/HackSing/agent-boost)

> Part of **[Agent Boost](https://github.com/HackSing/agent-boost)** (combining `agent-fast` acceleration/telemetry and `docs-harness` investigation & engineering governance). The npm package, CLI binaries (`agent-fast`, `agent-fast-mcp`), MCP server/tool prefixes, and environment variables retain their `agent-fast` names for backward compatibility.
>
> Built on a host-agnostic engine evolved from [`agy-fast`](https://github.com/INK-Q/agy-fast) (MIT; see [`NOTICE`](NOTICE)), redesigned for multi-agent workbenches where different agents have different bottlenecks.

## Why Right-Sized Per-Agent Delivery?

Bluntly dumping the same heavy MCP server onto every agent hurts minimalist agents (`pi`) and duplicates strong native tools (Claude Code / Codex single-file editing). `agent-fast` adapts automatically per host:

| Host | Primary Bottleneck | Default `agent-fast` Delivery |
| :--- | :--- | :--- |
| **Antigravity** (Desktop / CLI / Orca ACP) | Serial cloud tool approval + 8.8 KB inline spill | Full native plugin: 5 eager MCP tools + 8.8 KB guard + `SessionStart` hook + rules (replacing legacy `agy-fast` requires explicit `--replace-agy-fast`) |
| **Claude Code** | Multi-turn exploration + noisy test logs + cold starts | Trimmed MCP (`batch_search`, `quick_outline`, `read_slices`, `run_checks`) + native `SessionStart` hook + compact `CLAUDE.md` rules |
| **Codex CLI** | Multi-turn exploration + noisy test logs + cold starts | Trimmed MCP in `config.toml` + `hooks.json` `SessionStart` bridge with persisted `[hooks.state]` trust + compact `AGENTS.md` rules |
| **DeepSeek Harness (DSH)** | Repeated exploration and checks | Native Cordis plugin: 4 tools + automatic session-start workspace snapshot + conservative read-only `pwsh` fast path + compact rules, plus `doctor --dsh-usage` (MCP fallback via `--dsh-transport mcp`) |
| **`pi` / `oh-my-pi`** | Ultra-low system prompt overhead | Zero-MCP CLI shim + `<1 KB` on-demand `SKILL.md` + optional lightweight TS `SessionStart` Extension |
| **Orca Workbench** | Parallel Git worktrees repeating cold scans | Snapshot cache scoped to workspace, host, Orca worktree ID and byte budget + unified `agent-fast doctor --orca` health dashboard |

Antigravity rules list only configured tools. Read known ranges directly. For unfamiliar files over 300 lines, locate symbols first. This conservative budget leaves room for long lines and other context.

## Quick Start

```bash
# Preview what will be installed across all detected agents (zero side effects)
npx agent-fast install --dry-run

# Auto-detect and configure all installed agents on this machine
npx agent-fast install

# Only when choosing to disable legacy agy-fast
npx agent-fast install --targets antigravity --replace-agy-fast

# Check Orca + all hosted agents in one view
npx agent-fast doctor --orca
```

Engine preferences and output spills default to `~/.cache/agent-fast`. Set `AGENT_FAST_CACHE_DIR` to override the cache location or `AGENT_FAST_SPILL=off` to disable spills. Explicit `AGY_FAST_CACHE_DIR` and `AGY_FAST_SPILL` remain engine fallbacks. Each engine instance retains up to 20 files. Rotation also removes expired Agent Fast spills after 24 hours.

### Upgrading a source checkout

Before updating an old root checkout, stop hosts and back up the checkout including `dist/`, links, host settings and plugins. From the new monorepo root run `npm ci --prefix packages/agent-fast && npm run build`, then `cd packages/agent-fast`. Root builds leave the old root `dist/` intact. A root `npm link` can leave old commands active.

If previously linked, run `npm link` here after building. In Bash, check `type -a agent-fast agent-fast-mcp` and compare `agent-fast --version` with `node dist/agent-fast.mjs --version`. For an existing standalone install, preview with `node dist/agent-fast.mjs install --targets codex --dry-run`, substituting your original targets and options. After review repeat without `--dry-run`. Check absolute MCP and hook paths, restart hosts and verify loading. The root installer does not automatically adopt standalone installs. To roll back, stop hosts, restore the old checkout at its original path, repeat `npm link` there if previously linked, restore settings and plugins, then restart.

## DeepSeek Harness (DSH)

From the Fast package directory, run `npm ci` and `npm run build` first.

```bash
node dist/agent-fast.mjs install --targets dsh --dry-run
node dist/agent-fast.mjs install --targets dsh
node dist/agent-fast.mjs doctor
node dist/agent-fast.mjs doctor --dsh-usage --sessions 5
```

The adapter installs a native DSH Cordis plugin. It copies the built `dist/dsh-plugin.mjs` to `$DSH_HOME/agent-fast/dsh-plugin.mjs` (default `~/.dsh/agent-fast/dsh-plugin.mjs`), upserts the row `agent-fast-dsh` with the patch-file-relative name `./agent-fast/dsh-plugin.mjs` into `$DSH_HOME/cordis.patch.yml`, and removes/migrates the old `agent-fast-mcp` row. Unrelated YAML entries, comments, and `!!js` expressions are preserved. The plugin registers `batch_search`, `quick_outline`, `read_slices`, and `run_checks` directly in the DSH host process (no MCP subprocess) and injects the `[agent-fast startup snapshot]` user message once per session, durably across resume, through the `agent/pre-step` waterfall; home/root/empty directories are skipped and failures are fail-open.

The default tools are `batch_search`, `quick_outline`, `read_slices`, and `run_checks`. Tool `cwd` defaults to the DSH session workspace, and an explicit `cwd` argument wins. Use `--profile readonly` to omit command execution, `minimal` for search and outlines, or `full` to include `apply_edits`. To keep the legacy MCP client instead, pass `--dsh-transport mcp`. The installer also writes a marked section to `$DSH_HOME/AGENTS.md` using native tool names (or MCP names with the fallback), listing only the tools enabled by the selected profile. Run the install command again to migrate an MCP-only setup or change profiles. Use `node dist/agent-fast.mjs brief --host dsh` to preview the default guidance.

The native plugin also registers a conservative `tools/execute` fast path for `pwsh` (enabled by default via `interceptPwsh: true`; disable with `--dsh-intercept-pwsh false`). It only intercepts commands whose real PowerShell output can be reproduced byte-for-byte: `git status`/`log`/`grep`/`diff` simple forms (git is spawned directly with an argv array, no shell, and its real stdout/stderr/exit code are returned), single-file `Get-Content`/`cat`/`type` with optional `-TotalCount`/`-First`/`-Head` or `-Tail`/`-Last` (read directly with PowerShell-compatible BOM/UTF-8 decoding, line splitting, and platform line endings; non-UTF-8 or oversized files fall back), and `Get-ChildItem`/`ls`/`dir` with `-Name` only (names only, no trailing slash, directories first in provider order, Windows Hidden attribute and dotfile behavior matched; table-producing forms and `-File`/`-Directory`/`-Force`/`-Recurse` fall back). `Select-String`/`rg` are not intercepted because their output cannot be guaranteed byte-identical. The fast path returns the canonical `pwsh` foreground shape so DSH renders it normally, with no agent-fast headers; any pipe, redirection, assignment, multiple statements, side effect, unsupported flag, non-workspace path, malformed argument, abort, timeout, spawn failure, or non-faithful case falls back to `next()`; hits and fallbacks are counted in memory only (no new session event types).

Node 20 supports the CLI. DSH log analysis requires built-in zstd support (Node 22.15+ LTS or 24+) and warns when unavailable.

`doctor --dsh-usage [--sessions N] [--json]` (default N=10) decompresses multi-frame `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` logs, skips corrupted frames, and reports per session: snapshot injection count, model/tool catalog, tool-call counts by name, `pwsh` command categories (`asar`, `node-script`, `readonly-explore`, `other`) and whether each command matches the fast-path classifier, plus elapsed time, job time, tool errors, and token usage totals when present.

ACP profiles apply startup patches only when DSH starts: restart DSH or open a new DSH session after installing or reinstalling. `doctor` checks the installed plugin file against `dist`, the plugin row (present, unique, profile, `interceptPwsh`), leftover MCP rows, and routing rules, and reports the restart requirement. Remove only the managed row, plugin file, and instruction block with `node dist/agent-fast.mjs uninstall --targets dsh`; the adapter leaves unrelated patches and instructions intact and refuses to overwrite a conflicting registration in the home patch.

## Codex Hook Trust

Codex only executes hooks that have persisted trust state in `~/.codex/config.toml`:

```toml
[hooks.state.'C:\Users\<user>\.codex\hooks.json:session_start:<groupIdx>:0']
enabled = true
trusted_hash = "sha256:<currentHash>"
```

`install --targets codex` appends the agent-fast `SessionStart` group to `~/.codex/hooks.json` after any existing groups (so the key index follows Orca's or user groups) and writes the matching managed `[hooks.state]` entries inside its marked `config.toml` block. On Windows both native backslash and forward-slash source-path key variants are written to mirror Codex; unrelated config, comments, foreign hooks, and foreign `hooks.state` entries are preserved. `uninstall --targets codex` removes the managed hook, MCP block, rules block, and managed trust entries. Reinstall is idempotent and refreshes stale group-index/hash entries.

To avoid hard-coding an undocumented hash algorithm, the adapter asks Codex itself: it runs `codex app-server` `hooks/list` against a temporary `CODEX_HOME` copy of `config.toml` + `hooks.json` (the real `~/.codex` is not touched by the query) and writes the returned `currentHash` for the hook's actual key index. The binary is discovered from `AGENT_FAST_CODEX_BIN` (explicit override), `PATH`, Orca's `codex-hook-trust.json`, `CODEX_CLI_PATH` in `config.toml`, common install locations, and (when listable) `%ProgramFiles%\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`; on this machine `%ProgramFiles%\WindowsApps` is not listable by regular users, so the Orca/config discovery paths are important. If the binary is not found or `hooks/list` fails/times out, install fails open: it never writes a guessed hash, still installs the hook, succeeds with a warning, and `doctor` reports the hook as untrusted (unhealthy) with instructions to approve it in the Codex Hooks UI, run Codex with `--dangerously-bypass-hook-trust`, or re-run install once Codex is available. `doctor` checks the managed `hooks.state` entry against `hooks/list`'s `currentHash` and reports `trusted`, `modified`/stale, `disabled`, `untrusted`, or `unverified` (binary unavailable) summary/details. Existing/manual unmarked trust entries that point at the managed hook's group index are treated as stale and cleaned/replaced on install/uninstall. See [`docs/codex-hook-trust.md`](docs/codex-hook-trust.md) for the probe findings and fallback notes.

`batch_search`, `quick_outline`, and `read_slices` also read Electron `.asar` archives in place through virtual paths — nothing is extracted to disk and no temporary files are created. Use the archive path (`.../resources/app.asar`) for whole-archive scope or an entry/directory path (`.../resources/app.asar/out/shared/foo.js`) in `path` / `paths` / `lineRanges` / `symbols`; `batch_search` supports text, regex, symbol, glob, and fuzzy queries inside archives and labels results with the virtual path so a follow-up `read_slices` or `quick_outline` works directly. `unpacked` entries are resolved from the sibling `<archive>.asar.unpacked/` directory. The archive header is parsed once and cached by resolved path + mtime + size; packed entries are read in place with positioned reads. Path traversal (`..` escaping the archive root) is rejected, and archives are guarded by header size (64 MB), entry count (200k), per-entry size (2 MB skipped in content search, 10 MB read cap), candidate cap (50k), 256 MB scan cap, and the normal call time budget; binary, lockfile, minified, sourcemap, and oversized entries are skipped by content search. Missing/invalid archives, missing entries, directory entries passed to outline/slice, and unsupported `git`/`related` queries inside an archive all return explicit errors.

Known limitations: the `pwsh` fast path stays deliberately conservative and only accelerates the small byte-faithful subset above whose paths stay inside the session workspace; everything else passes through to real `pwsh` (pipes, `Select-Object`, scripts, `Select-String`/`rg`, table listings, flags beyond `-Name`, outside-workspace paths, and non-UTF-8/oversized reads still spawn a process). `.asar` virtual paths cover Electron ASAR archives only (read-only, one archive at a time; symlink entries, nested archives, and `git`/`related` queries inside archives are unsupported, and archive scans report truncation when the scan budget is hit). The model still chooses its tools; the automatic snapshot, native tool schemas, and in-process fast path are the acceleration layers.

## Direct Zero-MCP CLI (Great for `pi`, Subagents & Scripts)

```bash
agent-fast search --path src --symbol MyClass --related src/my-class.ts
agent-fast outline src/a.ts src/b.ts --skeleton
agent-fast slice src/a.ts:1-80 src/b.ts::MyClass.run
agent-fast edit --best-effort --from-file edits.json
agent-fast check --compact --fail-fast "npm run typecheck" "npm test"
agent-fast snapshot
```

## License & Attribution

Licensed under the [MIT License](LICENSE). Core search, outliner, slice, edit, check, and snapshot engine modules under `src/engine/` derive from `agy-fast` v0.3.5 (MIT) — see [`NOTICE`](NOTICE) for full copyright and attribution.
