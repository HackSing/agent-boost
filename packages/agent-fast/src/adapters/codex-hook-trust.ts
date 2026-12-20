import pkg from "../../package.json" with { type: "json" };
import { managedCommand } from "./session-start.js";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExecutable } from "./fs-helpers.js";

/**
 * Codex hook trust support.
 *
 * Codex only executes hooks that have persisted trust state in config.toml:
 *
 *   [hooks.state.'<sourcePath>:<event>:<groupIdx>:<hookIdx>']
 *   enabled = true
 *   trusted_hash = "sha256:<currentHash>"
 *
 * The hash is path-independent (verified with temporary CODEX_HOME probes) but
 * is derived from the normalized hook identity (event, matcher and every
 * effective handler field: message, event, timeout, async, statusMessage,
 * onFailure, includeWorkspaceRoots, additionalContextLimit). Codex exposes the
 * canonical `currentHash` over the `hooks/list` JSON-RPC method, and `codex
 * app-server` is cheap (~100 ms). Rather than re-implementing an undocumented
 * hash algorithm (which could drift between Codex versions), we query
 * `hooks/list` against a temporary CODEX_HOME copy of the user's config and
 * hooks files, then write the returned hash locally. When the Codex binary
 * cannot be found or the query fails, trust is left unwritten (fail open) and
 * doctor reports the hook as untrusted with recovery instructions.
 */

export interface CodexHookQueryOptions {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** Absolute path of the user's real ~/.codex/hooks.json (for key paths only). */
  hooksJsonPath: string;
  hooksJsonText: string;
  configTomlText: string;
  /** When installing, only trust the exact command in the proposed document. */
  expectedCommand?: string;
  timeoutMs?: number;
}

export type CodexHookQueryResult =
  | {
      ok: true;
      binaryPath: string;
      currentHash: string;
      hookKey: string;
      eventKey: string;
      groupIndex: number;
      hookIndex: number;
    }
  | {
      ok: false;
      binaryPath?: string;
      reason: string;
    };

export interface CodexBinaryCandidate {
  path: string;
  source: string;
}

export interface HookStateEntry {
  key: string;
  enabled?: boolean;
  trustedHash?: string;
}

interface HookStateSection extends HookStateEntry {
  start: number;
  end: number;
}

interface TomlLine {
  text: string;
  start: number;
  end: number;
}

export const CODEX_TRUST_GUIDANCE =
  "Approve the hook in the Codex Hooks UI, run Codex with `--dangerously-bypass-hook-trust`, or re-run `agent-fast install --targets codex` once Codex is available.";

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/i;
const DEFAULT_QUERY_TIMEOUT_MS = 8000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeSourcePathForCompare(filePath: string): string {
  const unified = filePath.replace(/\\/g, "/").replace(/\/+/g, "/");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

function isWithinDir(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a per-user directory (APPDATA/LOCALAPPDATA/etc.) without leaking the
 * host machine's environment into isolated test homes. If the env value is not
 * inside `homeDir`, derive the conventional location from `homeDir` instead.
 */
function resolveUserDir(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  envKey: string,
  relParts: readonly string[],
): string {
  const fromEnv = env[envKey]?.trim();
  if (fromEnv && isWithinDir(fromEnv, homeDir)) return fromEnv;
  return path.join(homeDir, ...relParts);
}

function extractConfigTomlCodexPaths(configTomlText: string | undefined): string[] {
  if (!configTomlText) return [];
  const candidates: string[] = [];
  const cliPathRe = /CODEX_CLI_PATH\s*=\s*(['"])([^'"\r\n]+)\1/gi;
  let match: RegExpExecArray | null;
  while ((match = cliPathRe.exec(configTomlText)) !== null) {
    candidates.push(match[2]!.trim());
  }
  // Fallback: any quoted value that looks like a codex executable.
  const quotedRe = /(['"])([^'"\r\n]*codex(?:\.exe|\.cmd|\.bat|\.mjs))\1/gi;
  while ((match = quotedRe.exec(configTomlText)) !== null) {
    const value = match[2]!.trim();
    if (value && !candidates.includes(value)) candidates.push(value);
  }
  return candidates;
}

async function existingCandidate(
  candidates: readonly CodexBinaryCandidate[],
  tried: Set<string>,
): Promise<CodexBinaryCandidate | undefined> {
  for (const candidate of candidates) {
    const raw = candidate.path?.trim();
    if (!raw) continue;
    const resolved = path.resolve(raw);
    const key =
      process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (tried.has(key)) continue;
    tried.add(key);
    try {
      await fs.access(resolved);
      return { path: resolved, source: candidate.source };
    } catch {
      // continue
    }
  }
  return undefined;
}

async function orcaCodexCandidates(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<CodexBinaryCandidate[]> {
  const orcaDirs: string[] = [];
  const envOrca = env.ORCA_USER_DATA_PATH?.trim();
  if (envOrca && isWithinDir(envOrca, homeDir)) orcaDirs.push(envOrca);
  if (process.platform === "win32") {
    orcaDirs.push(
      path.join(
        resolveUserDir(env, homeDir, "APPDATA", ["AppData", "Roaming"]),
        "orca",
      ),
    );
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    if (xdg && isWithinDir(xdg, homeDir)) orcaDirs.push(path.join(xdg, "orca"));
    orcaDirs.push(path.join(homeDir, ".config", "orca"));
  }

  const found: Array<CodexBinaryCandidate & { mtimeMs: number }> = [];
  for (const dir of new Set(orcaDirs)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        await fs.readFile(path.join(dir, "codex-hook-trust.json"), "utf8"),
      );
    } catch {
      continue;
    }
    const binaries = (parsed as { binaries?: Record<string, unknown> })?.binaries;
    if (!binaries || typeof binaries !== "object") continue;
    for (const rawKey of Object.keys(binaries)) {
      const candidatePath = path.normalize(rawKey);
      try {
        const stat = await fs.stat(candidatePath);
        if (!stat.isFile()) continue;
        found.push({
          path: candidatePath,
          source: "Orca codex-hook-trust.json",
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // stale Orca entry
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map(({ path: p, source }) => ({ path: p, source }));
}

/**
 * Locate the Codex CLI executable without relying on it being on PATH.
 * Order: explicit override, PATH, Orca's codex-hook-trust.json, user
 * config.toml CODEX_CLI_PATH, common Windows/local install locations, and
 * (when listable) WindowsApps OpenAI.Codex_* packages.
 */
export async function findCodexBinary(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  configTomlText?: string,
): Promise<CodexBinaryCandidate | undefined> {
  const tried = new Set<string>();

  const overrides: CodexBinaryCandidate[] = [];
  for (const key of ["AGENT_FAST_CODEX_BIN", "CODEX_CLI_PATH"] as const) {
    const value = env[key]?.trim();
    if (value) overrides.push({ path: value, source: `env ${key}` });
  }
  const fromOverride = await existingCandidate(overrides, tried);
  if (fromOverride) return fromOverride;

  const onPath = await findExecutable("codex", env);
  if (onPath) {
    const fromPath = await existingCandidate(
      [{ path: onPath, source: "PATH" }],
      tried,
    );
    if (fromPath) return fromPath;
  }

  const fromOrca = await existingCandidate(
    await orcaCodexCandidates(env, homeDir),
    tried,
  );
  if (fromOrca) return fromOrca;

  const fromConfig = await existingCandidate(
    extractConfigTomlCodexPaths(configTomlText).map((p) => ({
      path: p,
      source: "codex config.toml CODEX_CLI_PATH",
    })),
    tried,
  );
  if (fromConfig) return fromConfig;

  const localCandidates: CodexBinaryCandidate[] = [];
  if (process.platform === "win32") {
    const localAppData = resolveUserDir(env, homeDir, "LOCALAPPDATA", [
      "AppData",
      "Local",
    ]);
    for (const rel of [
      ["Programs", "OpenAI", "Codex", "bin", "codex.exe"],
      ["Programs", "OpenAI", "Codex", "codex.exe"],
      ["Programs", "OpenAI Codex", "codex.exe"],
      ["Programs", "Codex", "codex.exe"],
      ["Microsoft", "WindowsApps", "codex.exe"],
      ["Codex", "codex.exe"],
    ]) {
      localCandidates.push({
        path: path.join(localAppData, ...rel),
        source: "local AppData",
      });
    }
    localCandidates.push({
      path: path.join(homeDir, ".codex", "bin", "codex.exe"),
      source: "home .codex/bin",
    });
  } else {
    for (const rel of [
      [".local", "bin", "codex"],
      [".codex", "bin", "codex"],
    ]) {
      localCandidates.push({
        path: path.join(homeDir, ...rel),
        source: "home bin",
      });
    }
    localCandidates.push(
      { path: "/usr/local/bin/codex", source: "system bin" },
      { path: "/opt/homebrew/bin/codex", source: "system bin" },
    );
  }
  const fromLocal = await existingCandidate(localCandidates, tried);
  if (fromLocal) return fromLocal;

  if (process.platform === "win32") {
    const programRoots = [
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
      "C:\\Program Files",
    ]
      .map((v) => v?.trim())
      .filter((v): v is string => Boolean(v));
    for (const root of [...new Set(programRoots)]) {
      const appsDir = path.join(root, "WindowsApps");
      let entries: import("node:fs").Dirent[] = [];
      try {
        entries = await fs.readdir(appsDir, { withFileTypes: true });
      } catch {
        // WindowsApps is typically not listable by regular users; ignore.
        continue;
      }
      const packages = entries
        .filter((e) => e.isDirectory() && /^OpenAI\.Codex_/i.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      const windowsAppsCandidates = packages.map((name) => ({
        path: path.join(appsDir, name, "app", "resources", "codex.exe"),
        source: "WindowsApps",
      }));
      const found = await existingCandidate(windowsAppsCandidates, tried);
      if (found) return found;
    }
  }

  return undefined;
}

interface SpawnQueryResult {
  ok: boolean;
  result?: unknown;
  reason?: string;
}

function runHooksListQuery(
  binaryPath: string,
  codexHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<SpawnQueryResult> {
  return new Promise((resolve) => {
    const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(binaryPath);
    const command = isNodeScript ? process.execPath : binaryPath;
    const args = isNodeScript ? [binaryPath, "app-server"] : ["app-server"];
    const useShell =
      process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath);

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: { ...env, CODEX_HOME: codexHome },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: useShell,
      });
    } catch (error) {
      resolve({ ok: false, reason: `failed to start Codex: ${messageOf(error)}` });
      return;
    }

    let settled = false;
    let sentList = false;
    let stdoutBuf = "";
    let stderrBuf = "";
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: SpawnQueryResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const awaitExit = new Promise<void>((res) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          res();
          return;
        }
        let done = false;
        let fallback: NodeJS.Timeout | undefined;
        const end = (): void => {
          if (done) return;
          done = true;
          if (fallback) clearTimeout(fallback);
          res();
        };
        child.once("exit", end);
        child.once("close", end);
        child.once("error", end);
        try {
          child.stdin?.destroy();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          end();
        }
        fallback = setTimeout(end, 1500);
        fallback.unref?.();
      });
      void awaitExit.then(() => resolve(result));
    };

    const fail = (reason: string): void => {
      const stderr = stderrBuf.trim().slice(0, 400);
      finish({ ok: false, reason: stderr ? `${reason}: ${stderr}` : reason });
    };

    child.on("error", (error) => {
      fail(`failed to start Codex app-server (${messageOf(error)})`);
    });
    child.stdin?.on("error", () => {
      // ignore EPIPE while shutting down
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-2000);
    });

    const send = (payload: unknown): void => {
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // child already gone; error handler settles the promise
      }
    };

    timer = setTimeout(() => {
      fail(`hooks/list timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      let newline = stdoutBuf.indexOf("\n");
      while (newline >= 0) {
        const line = stdoutBuf.slice(0, newline).replace(/\r$/, "");
        stdoutBuf = stdoutBuf.slice(newline + 1);
        newline = stdoutBuf.indexOf("\n");
        if (!line.trim()) continue;
        let message: {
          id?: number | string;
          method?: string;
          error?: unknown;
          result?: unknown;
        };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (message.id === 1 && !sentList) {
          if (message.error) {
            fail(`hooks/list initialize failed: ${JSON.stringify(message.error)}`);
            return;
          }
          sentList = true;
          send({ jsonrpc: "2.0", method: "initialized" });
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "hooks/list",
            params: { cwds: [cwd] },
          });
        } else if (message.id === 2) {
          if (message.error) {
            fail(`hooks/list failed: ${JSON.stringify(message.error)}`);
          } else {
            finish({ ok: true, result: message.result });
          }
          return;
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: pkg.name, version: pkg.version } },
    });
  });
}

interface CodexHooksListEntry {
  key?: unknown;
  command?: unknown;
  sourcePath?: unknown;
  currentHash?: unknown;
}

function parseHookKey(
  key: string,
): { sourcePath: string; eventKey: string; groupIndex: number; hookIndex: number } | null {
  const match = /^(.*):([^:]+):(\d+):(\d+)$/.exec(key);
  if (!match) return null;
  const groupIndex = Number(match[3]);
  const hookIndex = Number(match[4]);
  if (!Number.isInteger(groupIndex) || !Number.isInteger(hookIndex)) return null;
  return {
    sourcePath: match[1]!,
    eventKey: match[2]!,
    groupIndex,
    hookIndex,
  };
}

/**
 * Query Codex's own `hooks/list` for the agent-fast SessionStart hook using a
 * temporary CODEX_HOME populated with copies of the user's config/hooks text.
 * The real ~/.codex is never modified. Returns the exact key hash Codex
 * expects in `[hooks.state.'...']`.
 */
export async function queryCodexHookTrust(
  opts: CodexHookQueryOptions,
): Promise<CodexHookQueryResult> {
  const binary = await findCodexBinary(
    opts.env,
    opts.homeDir,
    opts.configTomlText,
  );
  if (!binary) {
    return {
      ok: false,
      reason:
        "Codex CLI binary not found (set AGENT_FAST_CODEX_BIN or install Codex)",
    };
  }

  let root: string | undefined;
  try {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-fast-codex-"));
    const codexHome = path.join(root, "codex-home");
    const cwd = path.join(root, "cwd");
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(codexHome, "hooks.json"), opts.hooksJsonText, "utf8");
    await fs.writeFile(path.join(codexHome, "config.toml"), opts.configTomlText, "utf8");

    const query = await runHooksListQuery(
      binary.path,
      codexHome,
      cwd,
      opts.env,
      opts.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
    );
    if (!query.ok) {
      return { ok: false, binaryPath: binary.path, reason: query.reason ?? "hooks/list failed" };
    }

    const result = query.result as
      | {
          data?: Array<{
            hooks?: CodexHooksListEntry[];
            warnings?: string[];
            errors?: Array<unknown>;
          }>;
        }
      | undefined;
    const entries = Array.isArray(result?.data) ? result!.data : [];
    const warnings = entries.flatMap((entry) =>
      Array.isArray(entry.warnings) ? entry.warnings : [],
    );
    const allHooks = entries.flatMap((entry) =>
      Array.isArray(entry.hooks) ? entry.hooks : [],
    );
    const tempHooksPath = normalizeSourcePathForCompare(
      path.join(codexHome, "hooks.json"),
    );
    const matchesMarker = (hook: CodexHooksListEntry): boolean =>
      managedCommand("codex", hook.command) &&
      (opts.expectedCommand === undefined || hook.command === opts.expectedCommand);
    const sourceMatches = (hook: CodexHooksListEntry): boolean =>
      typeof hook.sourcePath === "string" &&
      normalizeSourcePathForCompare(hook.sourcePath) === tempHooksPath;
    const managed =
      allHooks.find((hook) => matchesMarker(hook) && sourceMatches(hook));
    if (!managed) {
      return {
        ok: false,
        binaryPath: binary.path,
        reason: `hooks/list did not report the agent-fast SessionStart hook${
          warnings.length ? ` (${warnings.join("; ")})` : ""
        }`,
      };
    }

    const currentHash =
      typeof managed.currentHash === "string" ? managed.currentHash : "";
    if (!SHA256_HASH_RE.test(currentHash)) {
      return {
        ok: false,
        binaryPath: binary.path,
        reason:
          "hooks/list returned no valid sha256 currentHash for the agent-fast hook",
      };
    }
    const hookKey = typeof managed.key === "string" ? managed.key : "";
    const parsedKey = parseHookKey(hookKey);
    if (!parsedKey || normalizeSourcePathForCompare(parsedKey.sourcePath) !== tempHooksPath) {
      return {
        ok: false,
        binaryPath: binary.path,
        reason: `hooks/list returned an unrecognized hook key: ${hookKey}`,
      };
    }
    return {
      ok: true,
      binaryPath: binary.path,
      currentHash,
      hookKey,
      eventKey: parsedKey.eventKey,
      groupIndex: parsedKey.groupIndex,
      hookIndex: parsedKey.hookIndex,
    };
  } catch (error) {
    return {
      ok: false,
      binaryPath: binary.path,
      reason: `hooks/list query failed: ${messageOf(error)}`,
    };
  } finally {
    if (root) {
      try {
        await fs.rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

function splitLinesWithOffsets(text: string): TomlLine[] {
  const lines: TomlLine[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let next = text.indexOf("\n", cursor);
    if (next < 0) next = text.length;
    else next += 1;
    const raw = text.slice(cursor, next);
    lines.push({
      text: raw.replace(/\r?\n$/, ""),
      start: cursor,
      end: next,
    });
    cursor = next;
  }
  return lines;
}

const TOML_HEADER_RE = /^\s*\[(?!\[)([^\]]+)\]\s*(?:#.*)?$/;

function parseTomlQuotedKey(token: string): string | null {
  if (token.startsWith("'")) {
    const end = token.indexOf("'", 1);
    if (end < 0) return null;
    return token.slice(1, end);
  }
  if (token.startsWith('"')) {
    let i = 1;
    let out = "";
    while (i < token.length) {
      const char = token[i]!;
      if (char === '"') return out;
      if (char === "\\") {
        const next = token[i + 1];
        if (next === undefined) return null;
        const escapes: Record<string, string> = {
          "\\": "\\",
          '"': '"',
          n: "\n",
          r: "\r",
          t: "\t",
          b: "\b",
          f: "\f",
        };
        if (next in escapes) {
          out += escapes[next];
          i += 2;
          continue;
        }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(token.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(token.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        out += next;
        i += 2;
        continue;
      }
      out += char;
      i += 1;
    }
    return null;
  }
  const bare = /^([A-Za-z0-9_-]+)/.exec(token);
  return bare ? bare[1]! : null;
}

function parseHooksStateHeaderKey(inner: string): string | null {
  const trimmed = inner.trim();
  if (!trimmed.startsWith("hooks.state")) return null;
  let rest = trimmed.slice("hooks.state".length);
  if (!rest.startsWith(".")) return null;
  rest = rest.slice(1).trim();
  if (!rest) return null;
  return parseTomlQuotedKey(rest);
}

function parseHookStateSections(configText: string): HookStateSection[] {
  const lines = splitLinesWithOffsets(configText);
  const headers: Array<{ lineIndex: number; key: string | null }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = TOML_HEADER_RE.exec(lines[i]!.text);
    if (!match) continue;
    headers.push({
      lineIndex: i,
      key: parseHooksStateHeaderKey(match[1]!),
    });
  }

  const sections: HookStateSection[] = [];
  for (let h = 0; h < headers.length; h += 1) {
    const header = headers[h]!;
    if (!header.key) continue;
    const nextHeaderLine =
      h + 1 < headers.length ? headers[h + 1]!.lineIndex : lines.length;
    const start = lines[header.lineIndex]!.start;
    const end =
      nextHeaderLine < lines.length ? lines[nextHeaderLine]!.start : configText.length;
    const body = lines
      .slice(header.lineIndex + 1, nextHeaderLine)
      .map((line) => line.text)
      .join("\n");
    const enabledMatch = /^\s*enabled\s*=\s*(true|false)\b/m.exec(body);
    const hashMatch = /^\s*trusted_hash\s*=\s*(['"])([^'"]*)\1/m.exec(body);
    sections.push({
      key: header.key,
      enabled: enabledMatch ? enabledMatch[1] === "true" : undefined,
      trustedHash: hashMatch ? hashMatch[2] : undefined,
      start,
      end,
    });
  }
  return sections;
}

/** Parse every `[hooks.state.'<key>']` entry in a config.toml text. */
export function parseHooksState(configText: string): HookStateEntry[] {
  return parseHookStateSections(configText).map(({ key, enabled, trustedHash }) => ({
    key,
    enabled,
    trustedHash,
  }));
}

function escapeBasicString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function tomlKeyToken(key: string): string {
  if (!key.includes("'") && !/[\r\n]/.test(key)) return `'${key}'`;
  return `"${escapeBasicString(key)}"`;
}

/**
 * Build the hooks.state keys Codex checks for a hook. On Windows Codex writes
 * and reads both the native backslash path and forward-slash variant; native
 * is the one that actually grants trust, and both are emitted to mirror Codex.
 */
export function codexHookStateKeys(
  hooksJsonPath: string,
  eventKey: string,
  groupIndex: number,
  hookIndex = 0,
): string[] {
  const nativePath = path.resolve(hooksJsonPath);
  const forwardPath = nativePath.replace(/\\/g, "/");
  const variants = forwardPath !== nativePath ? [nativePath, forwardPath] : [nativePath];
  return variants.map(
    (sourcePath) => `${sourcePath}:${eventKey}:${groupIndex}:${hookIndex}`,
  );
}

export function buildManagedHooksStateToml(opts: {
  hooksJsonPath: string;
  eventKey: string;
  groupIndex: number;
  hookIndex: number;
  currentHash: string;
  enabled?: boolean;
}): string {
  if (!SHA256_HASH_RE.test(opts.currentHash)) return "";
  return codexHookStateKeys(
    opts.hooksJsonPath,
    opts.eventKey,
    opts.groupIndex,
    opts.hookIndex,
  )
    .map(
      (key) =>
        `[hooks.state.${tomlKeyToken(key)}]\nenabled = ${opts.enabled ?? true}\ntrusted_hash = "${escapeBasicString(opts.currentHash)}"`,
    )
    .join("\n\n");
}

function findMarkerRegion(
  text: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number } | null {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker);
  if (start < 0 || end <= start) return null;
  return { start, end: end + endMarker.length };
}

/**
 * Remove managed `[hooks.state.'...']` sections from config.toml text.
 * Only entries whose key is for our exact hooks.json source path, the
 * session_start event, hook index 0 and a managed group index are removed, so
 * Codex's own/foreign hook state entries are preserved. Sections inside the
 * agent-fast marked block are optionally protected (install rewrites that
 * block wholesale, which keeps reinstalls byte-idempotent).
 */
export function removeManagedHooksState(
  configText: string,
  opts: {
    hooksJsonPath: string;
    managedIndexes: Iterable<number>;
    eventKey?: string;
    hookIndex?: number;
    protectMarker?: { style: "hash" | "html"; tag?: string };
  },
): { text: string; removedKeys: string[] } {
  const managed = new Set<number>(opts.managedIndexes);
  if (managed.size === 0) return { text: configText, removedKeys: [] };
  const eventKey = opts.eventKey ?? "session_start";
  const hookIndex = opts.hookIndex ?? 0;
  const targetPath = normalizeSourcePathForCompare(opts.hooksJsonPath);
  const protectedRegion = opts.protectMarker
    ? findMarkerRegion(
        configText,
        opts.protectMarker.style === "hash"
          ? `# ${opts.protectMarker.tag ?? "agent-fast"}:start`
          : `<!-- ${opts.protectMarker.tag ?? "agent-fast"}:start -->`,
        opts.protectMarker.style === "hash"
          ? `# ${opts.protectMarker.tag ?? "agent-fast"}:end`
          : `<!-- ${opts.protectMarker.tag ?? "agent-fast"}:end -->`,
      )
    : null;

  const removed = parseHookStateSections(configText).filter((section) => {
    if (
      protectedRegion &&
      section.start >= protectedRegion.start &&
      section.start < protectedRegion.end
    ) {
      return false;
    }
    const parsed = parseHookKey(section.key);
    if (!parsed) return false;
    return (
      parsed.eventKey === eventKey &&
      parsed.hookIndex === hookIndex &&
      managed.has(parsed.groupIndex) &&
      normalizeSourcePathForCompare(parsed.sourcePath) === targetPath
    );
  });
  if (removed.length === 0) return { text: configText, removedKeys: [] };

  let out = "";
  let cursor = 0;
  for (const section of removed) {
    out += configText.slice(cursor, section.start);
    const lines = configText.slice(section.start, section.end).split(/\r?\n/);
    const settings = lines.slice(1).filter(line => line.trim() && !line.trim().startsWith("#"));
    if (!lines[0]?.trim().endsWith("]") || settings.length !== 2 || !settings.every(line =>
      /^\s*(?:enabled\s*=\s*true|trusted_hash\s*=\s*"sha256:[a-f0-9]{64}")\s*$/i.test(line))) {
      throw new Error(`Ambiguous hooks.state for ${section.key}; refusing to remove`);
    }
    out += lines.slice(1).filter(line => line.trim().startsWith("#")).map(line => line + "\n").join("");
    cursor = section.end;
  }
  out += configText.slice(cursor);
  return { text: out, removedKeys: removed.map((section) => section.key) };
}
