# Codex Hook Trust Notes

Codex CLI (verified with `codex-cli 0.178.0-alpha.5` on Windows) silently skips
hooks that do not have persisted trust state. This note records the behavior
discovered while fixing the Codex adapter and how `agent-fast` manages it.

## Trust state format

Trust lives in `~/.codex/config.toml`:

```toml
[hooks.state.'C:\Users\<user>\.codex\hooks.json:session_start:<groupIdx>:0']
enabled = true
trusted_hash = "sha256:<currentHash>"
```

- Key format: `<sourcePath>:<eventSnakeCase>:<groupIdx>:<hookIdx>`. `<groupIdx>`
  is the index of the group in `hooks.<EventName>` in that source file;
  `<hookIdx>` is the index inside `group.hooks` (0 for our single bridge hook).
- Windows key paths are single-quoted TOML literal strings so backslashes stay
  literal. Codex writes both the native `C:\...` key and the forward-slash
  `C:/...` variant. On Windows only the native backslash key grants trust
  (`hooks/list` reports `untrusted` when only the slash variant is present);
  writing both mirrors Codex and is harmless.
- `hooks/list` reports `trustStatus`:
  - `trusted`: key present, `enabled = true`, `trusted_hash == currentHash`.
  - `modified`: key present but `trusted_hash` differs from `currentHash`.
  - `untrusted`: no state entry for that key.
  - `enabled = false` keeps `trustStatus: trusted` in `hooks/list`, but Codex
    will not run the hook; `agent-fast doctor` treats this as `disabled`.

## How `currentHash` is obtained

The hash is path-independent (moving `CODEX_HOME` does not change it) and
group-index-independent, but it changes when any effective hook identity field
changes: event, matcher, command, timeout (default 600 s, minimum 1 s),
`statusMessage`, `async`, `onFailure`, `includeWorkspaceRoots`, and
`additionalContextLimit`. On Windows `commandWindows` overrides `command` and
only the effective command is hashed.

Codex's internal hash input was not fully reverse-engineered (binary strings
suggest a normalized hook identity serialized to TOML in
`hooks/src/engine/dispatcher.rs`), so the adapter uses Approach B: it asks
Codex itself via the JSON-RPC method `hooks/list` on `codex app-server`.

Query flow (implemented in `src/adapters/codex-hook-trust.ts`):

1. Create a temp directory with `codex-home/{config.toml,hooks.json}` copied
   from the text the installer is about to write, plus a neutral empty `cwd`.
2. Spawn `codex app-server` with `CODEX_HOME=<temp>/codex-home` (the real
   `~/.codex` is never touched by the query).
3. Send `initialize` (`id: 1`), then after its response send the `initialized`
   notification and `hooks/list` (`id: 2`, `params: { cwds: [cwd] }`).
4. From `result.data[0].hooks[]`, find the hook whose `command` contains the
   `agent-fast-codex-session-start` marker and whose `sourcePath` is the temp
   `hooks.json`, then read its `key`, `currentHash`, and parsed group index.
5. Kill the child, wait for exit, and remove the temp directory (best effort).
   Typical latency is ~100 ms.

The adapter writes trust entries inside its marked `config.toml` block (around
`# agent-fast:start` / `# agent-fast:end`, after `[mcp_servers.agent-fast]`).
On reinstall the block is rewritten with the freshly queried hash, so stale
hash/index entries disappear. Unmarked managed state entries (for example from
manual fixes or earlier versions) are removed from the rest of `config.toml`
when their key matches our exact `hooks.json` path, `session_start`, hook index
`0`, and a managed group index; foreign hooks and their state entries are
preserved.

## Binary discovery and fail-open behavior

`findCodexBinary` tries, in order:

1. `AGENT_FAST_CODEX_BIN` (explicit override), `CODEX_CLI_PATH` env
2. `codex` on `PATH`
3. Orca's `%APPDATA%\orca\codex-hook-trust.json` (`binaries` keys; newest
   existing file wins) or `$ORCA_USER_DATA_PATH/codex-hook-trust.json`
4. `CODEX_CLI_PATH` quoted in `~/.codex/config.toml`
5. Common local install locations (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`,
   `%LOCALAPPDATA%\Microsoft\WindowsApps\codex.exe`, `~/.codex/bin`, etc.)
6. `%ProgramFiles%\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe` when
   that directory is listable (regular users usually get access denied;
   Orca's `codex-hook-trust.json` is the practical discovery path there)

Before installation and removal the adapter parses both the original and proposed
TOML, verifies the marked tables are independent, and checks unrelated values
survive. It edits the existing text to retain comments and formatting.

Reinstall preserves an explicit `enabled = false` from either managed path
variant. When the managed command or index changes, a successful probe refreshes
the hash at the new location and keeps the hook disabled. To re-enable it,
explicitly enable the managed hook in Codex (both path variants on Windows).

If no binary is found or `hooks/list` fails/times out:

- An unchanged hook at its previous index keeps its previous valid hash with
  a warning. If the adapter cannot safely carry a disabled entry forward, it
  stops before writing. Retry with Codex available and the managed handler
  present. For a new or changed enabled hook, installation proceeds without
  a trust entry and reports a warning.
- `doctor` reports the hook trust status in details/summary and becomes
  unhealthy for `disabled`. For `untrusted` or `modified`, it gives recovery
  instructions: approve the hook in the Codex Hooks UI, run Codex with
  `--dangerously-bypass-hook-trust`, or re-run `agent-fast install --targets
  codex` once Codex is available. When the binary is unavailable but a valid
  managed entry exists, doctor reports `unverified` (healthy with a warning).

## Verification

Using a temporary `HOME`/`CODEX_HOME` (not the real `~/.codex`), a fresh
`install --targets codex` produced `[hooks.state]` entries whose hash matched
Codex's own `hooks/list` output, and a subsequent real Codex `hooks/list`
against that temp home reported `trustStatus: "trusted"` for the agent-fast
`SessionStart` hook. Reinstall reported no changes and preserved foreign state.
