# Agent Boost

**Speed, token efficiency, root-cause investigation, and engineering governance for coding agents.**

[English](README.md) · [简体中文](README.zh-CN.md)

**Agent Boost** (`https://github.com/HackSing/agent-boost`) unifies two complementary toolsets in a single monorepo for multi-agent workbenches (**Google Antigravity**, **OpenAI Codex**, **Claude Code**, **DeepSeek Harness**, **`pi` / `oh-my-pi`**, **Orca**, **Qoder**, and **ZCode**):

- **[`agent-fast`](packages/agent-fast/README.md)** — multi-host acceleration, right-sized MCP / native plugin / CLI delivery, worktree-scoped workspace snapshots, token efficiency, and session telemetry (`doctor --dsh-usage`, `doctor --orca`).
- **[`docs-harness`](packages/docs-harness/README.md)** — investigation-first workflow, root-cause Stop hook, and lightweight engineering governance for Plan, Knowledge, Acceptance, and ADR assets.

> **Naming & Backward Compatibility Note:** **Agent Boost** is the external product name and repository (`HackSing/agent-boost`). To preserve backward compatibility across existing installations, host integrations, and scripts, internal package names (`agent-fast`, `docs-harness`), CLI commands (`agent-fast`, `agent-fast-mcp`, `scripts/harness.py`), MCP server/tool prefixes, host config markers, plugin paths, and environment variables intentionally retain their original `agent-fast` / `docs-harness` names.

---

## Repository Modules & Licensing Boundaries

The repository root provides optional host-management and diagnostics entrypoints and orchestrates local development and CI (`private: true`). Each package is independently versioned and installed without npm workspaces or joint publishing.

| Module & Docs | Imported Commit | Delivery & Licensing Boundary |
| --- | --- | --- |
| [Agent Fast](packages/agent-fast/README.md) ([中文](packages/agent-fast/README.zh-CN.md)) `0.1.1` | `92c53a3092c2a9e4ebb5f3e229f7e253f1f9572b` | Standalone npm package under [MIT](packages/agent-fast/LICENSE) and [NOTICE](packages/agent-fast/NOTICE) |
| [Docs Harness](packages/docs-harness/README.md) `2.46.5` | `b224e9904ba9ffa8d4a489ba8cf7d6bcf3f79eb5` | Source-distributed package (`private: true` in `package.json`), licensed under [MIT](packages/docs-harness/LICENSE) |

Licensed under the [MIT License](LICENSE); third-party attributions are listed in [NOTICE](NOTICE). Do not publish the repository root or `docs-harness` directly to npm.

---

## Quick Start (Source Checkout)

```bash
git clone https://github.com/HackSing/agent-boost.git
cd agent-boost
npm ci --prefix packages/agent-fast
npm run build
```

---

## Upgrading from a Legacy `agent-fast` Root Checkout

A root `dist/` from an older checkout (such as `c29cb7c`) may still be in use. It is now gitignored, and root builds warn while preserving it. Before updating, stop hosts and back up the old checkout (including untracked build artifacts), global links, host configs, and plugins, and record your install options. Keeping the old checkout side-by-side while choosing a stable long-term path for the new checkout is recommended.

Run the following from the monorepo root. The root has no `agent-fast` lockfile or bin, so running `npm ci` at root will fail, and root `npm link` will not switch old commands even if it succeeds. Updating a source checkout does not modify registry-installed packages.

```bash
npm ci --prefix packages/agent-fast && npm run build
# Continue after the build succeeds
fast="$(pwd -P)/packages/agent-fast"
node "$fast/dist/agent-fast.mjs" --version
(cd "$fast" && npm link)  # Only for previous npm link users
type -a agent-fast agent-fast-mcp
agent-fast --version
```

If using global links, verify `ls -l "$(npm prefix -g)/bin/"{agent-fast,agent-fast-mcp}` and `PATH` precedence. The CLI version should match the package (`0.1.1`). An older `pi` shim may appear earlier in `PATH`; use the absolute path above during migration. Update any custom scripts pointing to root `dist/` to `packages/agent-fast/dist/` while keeping your original working directories.

Existing single-package users continue using the single-package entrypoint; the root unified installer does not automatically adopt standalone installs. Using Codex as an example, adjust targets, profile, and DSH transport to match your existing setup, inspect the dry-run plan and conflicts, then apply:

```bash
opts=(--targets codex --profile default)
node "$fast/dist/agent-fast.mjs" install "${opts[@]}" --dry-run
# Run only after reviewing the plan
node "$fast/dist/agent-fast.mjs" install "${opts[@]}"
node "$fast/dist/agent-fast.mjs" doctor
```

Verify absolute MCP and hook paths for Codex and Claude, plus `pi` shims and extensions; update any manual configs to point to the new directory. Native DSH plugins and Antigravity copies also require reinstalling to refresh. Restart hosts and verify trust, MCP handshakes, and hooks before archiving old files.

To roll back, stop hosts, restore the old checkout and artifacts to their original path, run `npm ci && npm run build` (and `npm link` if previously linked) in the old root, restore backed-up host configs/plugins/shims, verify paths and versions, and restart. The root installer's transactional rollback does not apply to standalone single-package installs.

Maintainers can run `python3 -IBS integration/fast-cutover.py "$cache"` in a full POSIX checkout containing legacy commits, where `cache` is an offline npm cache directory primed with both old and new dependencies.

---

## Downstream Registry & Docs Harness Usage Metrics

Both root-level tools are standalone, zero-dependency, and manually invoked (never injected into agent sessions). The registry lives at `$HOME/.agent-fast-downstreams/projects.json` (private `0600`, empty by default, no auto-discovery).

```sh
npm run --silent downstream -- add my-app --path /absolute/path/to/repo --group core
npm run --silent downstream -- list
npm run --silent downstream -- status --group core
npm run --silent downstream -- remove my-app

npm run --silent metrics -- overview --days 30
npm run --silent metrics -- project my-app --from 2026-12-01 --to 2026-12-31 --json
npm run --silent metrics -- hosts --days 1 --json
```

`metrics` is strictly read-only over `.docs-harness/usage/YYYY-MM.jsonl` (`docs-harness/usage-event/v1`) for registered projects, reporting command distribution, exit codes, latency median/P95, asset-check pass rates, and warning/hit ratios. JSON output anonymizes project names as `P1`, `P2`, … unless `--include-names` is passed. The `hosts` subcommand reports separate read-only layers across Antigravity (unmapped conversations without a `Workspace:` marker stay in a dedicated bucket), Codex (`node:sqlite` with JSONL fallback), Orca, optional Windows Agent Fast counters, Docs Harness (registry by default, or explicit `--scan-dir ABS`), and global hook logs.

On Windows, `agent-fast stats` reuses the existing `measure.ts` instrumentation and is **off by default**: manage it with `agent-fast stats enable | pause | clear | doctor | today | weekly [--json]` (anonymous numeric shards under `%LOCALAPPDATA%\agent-fast\stats-v1\YYYY-MM.jsonl`, with no paths, commands, or arguments; daily context/logs replay remain disabled on Windows, so byte deltas stay `null`). Run `npm run test:registry && npm run test:metrics` to execute their unit tests.

---

## Read-Only Diagnostics

Run from a trusted monorepo root. Node 24 and Python 3.12 are recommended for full checks; install dependencies and build per [Verifying from the Root](#verifying-from-the-root) first. Diagnostics run only on manual invocation, never inject into agent sessions, never install or repair files, and do not accept installer flags.

```sh
node diagnostics/cli.mjs --target "$(pwd -P)"
npm run --silent diagnose -- --target "$(pwd -P)" --query "发布流程" --json
sandbox="$(mktemp -d)"
node diagnostics/cli.mjs --target "$(pwd -P)" --host codex --home "$sandbox" --json
```

By default, diagnostics inspect project snapshots and documentation assets. Knowledge retrieval runs only when a non-empty `--query` is supplied (up to 4096 UTF-8 bytes). Host inspection runs only when `--host codex --home ABS` are passed together (the example uses an empty temporary home). Paths must be existing absolute directories; root `/`, paths containing system temp roots, parent traversals, and symlinks (except macOS system temp aliases) are rejected. Do not concurrently mutate target directories during inspection.

Diagnostics have bounded scope; inspect degradation warnings even when commands succeed. Always run from a trusted POSIX monorepo checkout—never load controllers from an untrusted target project.

| Component | Scope & Limits |
| --- | --- |
| `snapshot` | Maps common top-level directory and manifest names into empty directories, empty files, or empty JSON objects in an isolated copy and runs a cache-free `agent-fast` snapshot. Scans at most 128 root entries plus up to 8 anonymized entries. Never reads target file contents or Git state. |
| `host` | Codex only. Checks root installer ledger, config existence, and basic syntax. Does not launch the host or verify trust, loading, or runtime state. |
| `assets` | Requires `.docs-harness/config.json`. Checks Plan, Knowledge, Acceptance, ADR, cross-asset relations, and `AGENTS.md` budget in non-strict fast mode (skips Git, source-symbol, commit-staleness, script-hygiene, and structure checks). Validates `docs/runtime-verification` packets individually and checks image headers/dimensions in isolated Python without full pixel analysis. Caps sanitized violation/warning buckets at 40 items per category. Use `npm run assets` for full source governance. |
| `knowledge` | Also requires a Harness project. Searches managed knowledge first, then Markdown/text/JSON files under `docs/` up to 512,000 bytes (excluding index, history, plan, managed-knowledge, acceptance, and review folders). With Git disabled, untracked and ignored files may match. Returns at most 5 relative refs (with line numbers for plain docs), conflicts, and omission counts—never raw body text. Review filenames before sharing reports. |

Docs selects Python 3.9+ strictly from system locations explicitly present on `PATH` (`/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, in that order), ignoring project virtual environments. If Python or the Fast build is missing, the other side still executes. Non-Harness projects skip doc checks with reason `not_harness`.

Text output lists requested components and deduplicated warning counts. Pass `--json` for a v1 report whose `components` object always contains `snapshot`, `host`, `assets`, and `knowledge` (each with `source`, `status`, `exitCode`, `truncated`, `warnings`, and `data`). Each component has a 10 s / 65,536-byte budget; exceeding limits marks `truncated: true` and fails that component while preserving partial evidence.

- Exit `0`: overall `ok` or `degraded` (normal runs are typically `degraded` due to sampling/fast-check notices).
- Exit `1`: overall `error` (any component error, timeout, invalid JSON, or zero succeeding components), preserving evidence from other components.
- Exit `2`: invalid arguments or paths. Run `node diagnostics/cli.mjs --help` for usage.

After building, run `npm run test:diagnostics` to execute unit tests and the [black-box diagnostics acceptance suite](integration/diagnostics/README.md). This entrypoint does not enable the [static contract drafts](contracts/README.md); both packages remain decoupled.

---

## Optional User-Level Host Management

Prepare Node 20+, npm, and Python 3.9+ in a trusted local POSIX checkout. Build `agent-fast` runtime and offline planning artifacts first and keep `packages/docs-harness/scripts` intact. Do not move the checkout or delete `dist/` after installation—some hosts launch `agent-fast` directly from this path. Both single-package entrypoints remain independently usable. Project `init` and `upgrade` do not invoke the root manager; pass `--host skip` to Docs Harness to update project files only.

```sh
npm ci --prefix packages/agent-fast
npm run build
node installer/cli.mjs --help
sandbox="$(mktemp -d)" && node installer/cli.mjs install --host codex --module both --home "$sandbox" --json
```

The final command previews changes against a temporary home directory. By default, commands target the current user's `$HOME`; pass `--home ABS` for another owned existing absolute directory (root `/`, parent traversals, and symlinks are rejected). DSH always targets `.dsh` under the target home. Every command except `rollback` requires one `--host` and one `--module`.

| Host | Available Modules |
| --- | --- |
| `codex`, `claude`, `dsh`, `antigravity` | `fast`, `docs`, `both` |
| `pi` | `fast` |
| `qoder`, `zcode` | `docs` |

All commands below are read-only previews. Append `--apply` to `install`, `uninstall`, or `rollback` after reviewing planned paths. Rollback uses the same home directory and the transaction UUID returned by an applied write. Pass `--silent` with `npm run` for clean JSON output.

```sh
npm run --silent host -- doctor --host codex --module both --json
node installer/cli.mjs install --host codex --module both --json
node installer/cli.mjs uninstall --host codex --module fast
node installer/cli.mjs rollback --id "$TRANSACTION_ID"
```

- `doctor` checks the local ledger and representative files (`managed` lists modules owned by the root manager; `present` only checks file existence). Trust (`unverified`), loading (`not_queried`), and runtime (`untested`) must be confirmed inside the host. Explicit disables are preserved; plugins are never downloaded.
- All commands support `--json` (`ok`, `action`, `applied`, `changes`, plus `id` on applied writes). Exit codes: `0` success, `2` invalid input, `1` failure. Legacy conflicts are not automatically migrated—back up and clean them with the original installer first.
- `both` plans `fast` then `docs` within a single transaction. Partial uninstall replays remaining modules from originals; shared Stop hook scripts remain until the last reference is removed. Modified managed files or permissions halt writes. Rollback may leave empty directories and the private signed ledger `~/.agent-fast-installer` (contains sensitive backups—do not share or delete). See [transaction design](installer/transaction.md) for crash recovery, loopback locking, and concurrency details.
- After building, run `npm run test:installer` and `npm run test:host-lifecycle` (covering the [7-host black-box suite](integration/host-lifecycle/README.md)).

### Switching Antigravity from `agy-fast` to `agent-fast`

Close Antigravity and back up your config first. The commands below preview switching to `agent-fast` while also planning `docs` (use `--module fast` for the accelerator only). After verifying paths and warnings, re-run with `--apply` and save the returned transaction ID:

```sh
node installer/cli.mjs install --host antigravity --module both --replace-agy-fast --json
node installer/cli.mjs uninstall --host antigravity --module fast
node installer/cli.mjs rollback --id "$TRANSACTION_ID"
```

- Without `--replace-agy-fast`, detecting a potentially enabled `agy-fast` stops `fast` installation. Installing `docs` alone does not touch accelerator plugins.
- Both preview and apply verify plugin manifests, rules, MCP, `SessionStart`, and runtime bundles offline byte-for-byte against the local build. Personal rules are validated separately.
- Explicit switching disables `agy-fast` and enables `agent-fast` across `~/.gemini/config/config.json` and `plugins/config.json` while preserving other fields; ambiguous or conflicting setups halt for manual review.
- The legacy plugin and its `rules/AGENTS.local.md` remain untouched in place; custom handwritten rules (excluding known Docs templates) are copied byte-for-byte to the new plugin unless a different target file already exists.
- `applied` confirms only the file transaction. After restarting Antigravity, verify via `agy plugin list` and the host panel that only one Fast MCP toolset and one Fast `SessionStart` hook are loaded.

Run `npm run test:antigravity` under Node 24 for the [Antigravity migration acceptance suite](integration/antigravity-migration/README.md).

---

## Verifying from the Root

Requires Node 20+, npm, Python 3.9+, and Git in a full Git checkout:

```sh
npm ci --prefix packages/agent-fast
npm run typecheck
npm run build
npm test
npm run pack:check
```

- `build` compiles `agent-fast` and runs the `docs-harness` self-test. `test:fast` and `test:docs` can be run separately (`test:docs` runs strict release/asset checks equivalent to `npm run assets` before running Python unit tests).
- Root verification uses the TypeScript version pinned in `packages/agent-fast/package-lock.json`. Standalone `docs-harness` users can point `DOCS_HARNESS_TS_MODULE_DIR` at a trusted `node_modules`.
- `pack:check` performs isolated offline tarball installs in temporary directories and verifies both binaries, MCP entrypoints, and Harness project initialization.

---

## Compatibility Entrypoints

```sh
python3 scripts/harness.py release sync --strict
python3 scripts/harness.py assets-check --target . --strict
python3 scripts/harness.py project check --target ../my-project
```

The root forwarder preserves the caller's working directory. Targets resolving to the monorepo root (or omitted at root) map to `packages/docs-harness`; all other targets resolve relative to the caller's cwd. You can run `sh scripts/githooks/pre-commit` directly for fast checks (the root pre-commit hook checks `docs-harness` only).

---

## Cross-Package Contracts

Before committing or releasing, run `python3 -IB contracts/check.py` from the monorepo root (Node 24, Python 3.9+, Git 2.31+). [Static contracts](contracts/README.md) run in their own CI job covering tool aliases, rule byte budgets, worktree paths, and Codex hooks, with zero external dependencies.

---

## Local Downstream Migration Rehearsal

Run [isolated rehearsal](integration/downstream/README.md) from a full checkout using Python 3.9+ and `/usr/bin/git` with an authorized local repository physical path and full commit SHA:

```sh
python3 -IBS integration/downstream/rehearse.py "$(pwd -P)" c29cb7cc8d13a68b0dda506ef42402dd4bef079d
npm run test:downstream
```

Rehearsal applies and rolls back strictly inside a disposable copy with `--host skip`.

---

## Offline Dual-Package Coexistence Regression

On POSIX with Python 3.11+, Node 20+, and Git, run the [coexistence test suite](integration/README.md). Prime the npm cache from the `agent-fast` lockfile first (or run the last line directly if already primed):

```sh
export COEXIST_CACHE="$(npm config get cache)"
npm ci --prefix packages/agent-fast --ignore-scripts --replace-registry-host=always --cache "$COEXIST_CACHE"
npm run test:integration
```

Full Python test coverage requires Pillow (`11.3.0` on Python 3.9, `13.0.0` on Python 3.12) and `python3.9` on `PATH`.
