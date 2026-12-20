/**
 * DSH `tools/execute` fast path for simple read-only `pwsh` exploration.
 *
 * The listener only short-circuits when the classifier returns a fast-path
 * plan, every path stays inside the session workspace, and the in-process
 * implementation can reproduce the real pwsh output faithfully. Any
 * uncertainty, unsupported form, failure, abort, or timeout falls through to
 * `next()` so the real `pwsh` tool runs and produces the authoritative result.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  classifyPwshCommand,
  type PwshFastPathPlan,
  type PwshGitPlan,
  type PwshListPlan,
  type PwshReadPlan,
} from "./pwsh-classifier.js";
import { isHomeOrSystemRoot } from "../engine/utils/snapshot.js";

export const PWSH_FASTPATH_DEFAULT_TIMEOUT_MS = 120_000;
export const PWSH_FASTPATH_MAX_READ_BYTES = 1_000_000;
export const PWSH_FASTPATH_MAX_CAPTURE_BYTES = 4_000_000;
export const PWSH_FASTPATH_ATTRIB_TIMEOUT_MS = 5_000;
export const PWSH_FASTPATH_EOL = process.platform === "win32" ? "\r\n" : "\n";

export interface PwshForegroundValue {
  kind: "foreground";
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutMs: number;
  stdout: { text: string; truncated: boolean };
  stderr: { text: string; truncated: boolean };
}

export interface PwshFastPathStats {
  pwshCalls: number;
  hits: number;
  fallbacks: number;
  fastPathByPlan: Record<string, number>;
  fallbackByReason: Record<string, number>;
}

export interface PwshFastPathExec {
  name?: unknown;
  arguments?: unknown;
  signal?: AbortSignal;
  agent?: { session?: { header?: { cwd?: unknown } } };
  [key: string]: unknown;
}

export type DshToolExecutionResult = Record<string, unknown>;

export interface PwshFastPathInterceptor {
  listener: (
    exec: PwshFastPathExec,
    next: () => Promise<DshToolExecutionResult>,
  ) => Promise<DshToolExecutionResult>;
  stats: PwshFastPathStats;
}

export interface PwshFastPathOptions {
  warn?: (message: string, err?: unknown) => void;
}

interface ParsedPwshArgs {
  ok: true;
  command: string;
  timeoutMs?: number;
  workdir?: string;
}

interface ParseFailure {
  ok: false;
  reason: string;
}

type PlanOutcome =
  | {
      ok: true;
      stdout: string;
      stderr: string;
      exitCode: number | null;
      signal: string | null;
    }
  | { ok: false; reason: string };

type SpawnOutcome =
  | {
      ok: true;
      stdout: string;
      stderr: string;
      exitCode: number | null;
      signal: string | null;
    }
  | { ok: false; reason: string };

function createStats(): PwshFastPathStats {
  return {
    pwshCalls: 0,
    hits: 0,
    fallbacks: 0,
    fastPathByPlan: {},
    fallbackByReason: {},
  };
}

function increment(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

export function buildPwshForegroundValue(
  cwd: string,
  stdoutText: string,
  timeoutMs: number = PWSH_FASTPATH_DEFAULT_TIMEOUT_MS,
  extra: { stderrText?: string; exitCode?: number | null; signal?: string | null } = {},
): PwshForegroundValue {
  return {
    kind: "foreground",
    cwd,
    exitCode: extra.exitCode === undefined ? 0 : extra.exitCode,
    signal: extra.signal ?? null,
    timedOut: false,
    aborted: false,
    timeoutMs,
    stdout: { text: stdoutText, truncated: false },
    stderr: { text: extra.stderrText ?? "", truncated: false },
  };
}

function parsePwshArgs(rawArgs: unknown): ParsedPwshArgs | ParseFailure {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, reason: "invalid pwsh arguments" };
  }
  const args = rawArgs as Record<string, unknown>;
  if (typeof args.command !== "string" || !args.command.trim()) {
    return { ok: false, reason: "invalid pwsh command" };
  }
  if (typeof args.description !== "string" || !args.description.trim()) {
    return { ok: false, reason: "invalid pwsh description" };
  }
  if (args.run_in_background === true) {
    return { ok: false, reason: "background command" };
  }
  if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
    return { ok: false, reason: "sandbox escalation requested" };
  }
  let timeoutMs: number | undefined;
  if (args.timeoutMs !== undefined) {
    if (typeof args.timeoutMs !== "number" || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
      return { ok: false, reason: "invalid timeoutMs" };
    }
    timeoutMs = args.timeoutMs;
  }
  let workdir: string | undefined;
  if (args.workdir !== undefined) {
    if (typeof args.workdir !== "string" || !args.workdir.trim()) {
      return { ok: false, reason: "invalid workdir" };
    }
    workdir = args.workdir.trim();
  }
  return { ok: true, command: args.command, timeoutMs, workdir };
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(root: string, target: string): boolean {
  const rootNorm = normalizeForCompare(root);
  const targetNorm = normalizeForCompare(target);
  if (rootNorm === targetNorm) return true;
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return targetNorm.startsWith(prefix);
}

async function realPathInside(rootReal: string, target: string): Promise<boolean> {
  try {
    const targetReal = await fs.realpath(target);
    return isPathInside(rootReal, targetReal);
  } catch {
    return false;
  }
}

function successOutcome(stdout: string): PlanOutcome {
  return { ok: true, stdout, stderr: "", exitCode: 0, signal: null };
}

/**
 * Spawn a program directly (argv array, no shell) and capture real
 * stdout/stderr bytes and exit status. Used only for git (fast path) and
 * Windows `attrib` hidden-attribute discovery.
 */
function spawnCapture(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  maxBytes: number,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, reason: "aborted" });
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: {
          ...process.env,
          NO_COLOR: "1",
          PAGER: "cat",
          GIT_PAGER: "cat",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolve({ ok: false, reason: "spawn failed" });
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const finish = (result: SpawnOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!result.ok) {
        try {
          child.kill();
        } catch {
          // Child already exited or could not be signalled.
        }
      }
      resolve(result);
    };
    onAbort = () => finish({ ok: false, reason: "aborted" });
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ ok: false, reason: "timed out" }), Math.max(1, timeoutMs));
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        finish({ ok: false, reason: "output exceeds fast-path limit" });
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > maxBytes) {
        finish({ ok: false, reason: "stderr exceeds fast-path limit" });
        return;
      }
      errChunks.push(chunk);
    });
    child.on("error", () => finish({ ok: false, reason: "spawn failed" }));
    child.on("close", (code, closeSignal) => {
      finish({
        ok: true,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        exitCode: code,
        signal: closeSignal ?? null,
      });
    });
  });
}

async function windowsHiddenNames(
  dirAbs: string,
  names: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{ ok: true; hidden: Set<string> } | { ok: false; reason: string }> {
  const hidden = new Set<string>();
  if (names.length === 0) return { ok: true, hidden };
  if (/^\\\\/.test(dirAbs)) {
    return { ok: false, reason: "UNC directory hidden-attribute lookup unsupported" };
  }
  const capture = await spawnCapture(
    "attrib",
    [path.join(dirAbs, "*"), "/d"],
    dirAbs,
    signal,
    PWSH_FASTPATH_ATTRIB_TIMEOUT_MS,
    PWSH_FASTPATH_MAX_CAPTURE_BYTES,
  );
  if (!capture.ok) return { ok: false, reason: `attrib ${capture.reason}` };
  if (capture.exitCode !== 0) return { ok: false, reason: "attrib exited nonzero" };
  const byPath = new Map<string, boolean>();
  for (const line of capture.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const driveMatch = /[A-Za-z]:\\/.exec(line);
    if (!driveMatch) return { ok: false, reason: "attrib output parse failed" };
    const attributes = line.slice(0, driveMatch.index).replace(/\s+/g, "");
    const fullPath = line.slice(driveMatch.index).trimEnd();
    byPath.set(normalizeForCompare(fullPath), attributes.includes("H"));
  }
  for (const name of names) {
    const key = normalizeForCompare(path.join(dirAbs, name));
    const isHidden = byPath.get(key);
    if (isHidden === undefined) return { ok: false, reason: "attrib entry mapping failed" };
    if (isHidden) hidden.add(name);
  }
  return { ok: true, hidden };
}

async function executeListPlan(
  plan: PwshListPlan,
  baseCwd: string,
  rootReal: string,
  signal: AbortSignal | undefined,
): Promise<PlanOutcome> {
  const dirAbs = path.resolve(baseCwd, plan.path);
  let stat;
  try {
    stat = await fs.stat(dirAbs);
  } catch {
    return { ok: false, reason: "list path does not exist" };
  }
  if (!stat.isDirectory()) return { ok: false, reason: "list path is not a directory" };
  if (!(await realPathInside(rootReal, dirAbs))) {
    return { ok: false, reason: "list path outside workspace" };
  }

  let entries;
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return { ok: false, reason: "list directory unreadable" };
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) {
      return { ok: false, reason: "directory contains symlink or special entry" };
    }
  }

  let hidden: Set<string>;
  if (process.platform === "win32") {
    const resolved = await windowsHiddenNames(
      dirAbs,
      entries.map((entry) => entry.name),
      signal,
    );
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    hidden = resolved.hidden;
  } else {
    hidden = new Set(entries.filter((entry) => entry.name.startsWith(".")).map((entry) => entry.name));
  }
  const visible = entries.filter((entry) => !hidden.has(entry.name));
  // Real PowerShell enumerates directories first, then files, preserving the
  // provider's underlying directory enumeration order within each group.
  const ordered = [
    ...visible.filter((entry) => entry.isDirectory()),
    ...visible.filter((entry) => !entry.isDirectory()),
  ];
  const stdout = ordered.map((entry) => `${entry.name}${PWSH_FASTPATH_EOL}`).join("");
  return successOutcome(stdout);
}

function decodeGetContentBuffer(buf: Buffer): { ok: true; text: string } | { ok: false; reason: string } {
  try {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(3));
      if (text.includes("\0")) return { ok: false, reason: "binary file" };
      return { ok: true, text };
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      if ((buf.length - 2) % 2 !== 0) return { ok: false, reason: "truncated UTF-16LE file" };
      const text = buf.subarray(2).toString("utf16le");
      if (text.includes("\0")) return { ok: false, reason: "binary file" };
      return { ok: true, text };
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      if ((buf.length - 2) % 2 !== 0) return { ok: false, reason: "truncated UTF-16BE file" };
      const swapped = Buffer.alloc(buf.length - 2);
      for (let i = 2; i + 1 < buf.length; i += 2) {
        swapped[i - 2] = buf[i + 1]!;
        swapped[i - 1] = buf[i]!;
      }
      const text = swapped.toString("utf16le");
      if (text.includes("\0")) return { ok: false, reason: "binary file" };
      return { ok: true, text };
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    if (text.includes("\0")) return { ok: false, reason: "binary file" };
    return { ok: true, text };
  } catch {
    return { ok: false, reason: "non-UTF-8 file encoding" };
  }
}

/** Split text the way PowerShell Get-Content emits lines (terminators removed). */
export function splitGetContentLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

async function executeReadPlan(
  plan: PwshReadPlan,
  baseCwd: string,
  rootReal: string,
): Promise<PlanOutcome> {
  const absPath = path.resolve(baseCwd, plan.path);
  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch {
    return { ok: false, reason: "read path does not exist" };
  }
  if (!stat.isFile()) return { ok: false, reason: "read path is not a regular file" };
  if (stat.size > PWSH_FASTPATH_MAX_READ_BYTES) {
    return { ok: false, reason: "read file exceeds fast-path size limit" };
  }
  if (!(await realPathInside(rootReal, absPath))) {
    return { ok: false, reason: "read path outside workspace" };
  }
  if (stat.size === 0) return successOutcome("");

  let buf: Buffer;
  try {
    buf = await fs.readFile(absPath);
  } catch {
    return { ok: false, reason: "read file unreadable" };
  }
  const decoded = decodeGetContentBuffer(buf);
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  let lines = splitGetContentLines(decoded.text);
  if (plan.tail !== undefined) {
    lines = lines.slice(Math.max(0, lines.length - plan.tail));
  } else if (plan.first !== undefined) {
    lines = lines.slice(0, plan.first);
  }
  const stdout = lines.map((line) => `${line}${PWSH_FASTPATH_EOL}`).join("");
  return successOutcome(stdout);
}

async function executeGitPlan(
  plan: PwshGitPlan,
  baseCwd: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<PlanOutcome> {
  const capture = await spawnCapture(
    "git",
    plan.args,
    baseCwd,
    signal,
    timeoutMs,
    PWSH_FASTPATH_MAX_CAPTURE_BYTES,
  );
  if (!capture.ok) return { ok: false, reason: `git ${capture.reason}` };
  return {
    ok: true,
    stdout: capture.stdout,
    stderr: capture.stderr,
    exitCode: capture.exitCode,
    signal: capture.signal,
  };
}

async function executePlan(
  plan: PwshFastPathPlan,
  baseCwd: string,
  rootReal: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<PlanOutcome> {
  switch (plan.kind) {
    case "list":
      return executeListPlan(plan, baseCwd, rootReal, signal);
    case "read":
      return executeReadPlan(plan, baseCwd, rootReal);
    case "git":
      return executeGitPlan(plan, baseCwd, signal, timeoutMs);
  }
}

type RaceOutcome =
  | { kind: "done"; outcome: PlanOutcome }
  | { kind: "aborted" };

function runPlanWithAbort(
  plan: PwshFastPathPlan,
  baseCwd: string,
  rootReal: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<RaceOutcome> {
  if (signal?.aborted) return Promise.resolve({ kind: "aborted" });
  const work: Promise<RaceOutcome> = executePlan(
    plan,
    baseCwd,
    rootReal,
    signal,
    timeoutMs,
  ).then(
    (outcome) => ({ kind: "done" as const, outcome }),
    () => ({ kind: "done" as const, outcome: { ok: false as const, reason: "engine threw" } }),
  );
  if (!signal) return work;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<RaceOutcome>((resolve) => {
    onAbort = () => resolve({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

export function createPwshFastPathInterceptor(
  options: PwshFastPathOptions = {},
): PwshFastPathInterceptor {
  const stats = createStats();
  const recordFallback = (reason: string): void => {
    stats.fallbacks += 1;
    increment(stats.fallbackByReason, reason);
  };

  const listener: PwshFastPathInterceptor["listener"] = async (exec, next) => {
    if (!exec || typeof exec !== "object" || exec.name !== "pwsh") {
      return next();
    }
    stats.pwshCalls += 1;
    try {
      const parsed = parsePwshArgs(exec.arguments);
      if (!parsed.ok) {
        recordFallback(parsed.reason);
        return next();
      }
      if (exec.signal?.aborted) {
        recordFallback("aborted");
        return next();
      }
      const classification = classifyPwshCommand(parsed.command);
      if (classification.kind !== "fastpath") {
        recordFallback(`classifier: ${classification.reason}`);
        return next();
      }
      const sessionCwd = exec.agent?.session?.header?.cwd;
      if (typeof sessionCwd !== "string" || !sessionCwd.trim()) {
        recordFallback("missing session cwd");
        return next();
      }
      const workspaceRoot = path.resolve(sessionCwd);
      let baseCwd = workspaceRoot;
      if (parsed.workdir !== undefined) {
        const candidate = path.resolve(workspaceRoot, parsed.workdir);
        if (!isPathInside(workspaceRoot, candidate)) {
          recordFallback("workdir outside workspace");
          return next();
        }
        baseCwd = candidate;
      }
      if (await isHomeOrSystemRoot(workspaceRoot)) {
        recordFallback("workspace is home or system root");
        return next();
      }
      const rootReal = await fs.realpath(workspaceRoot).catch(() => undefined);
      if (!rootReal) {
        recordFallback("workspace unreadable");
        return next();
      }
      const baseReal = await fs.realpath(baseCwd).catch(() => undefined);
      if (!baseReal || !isPathInside(rootReal, baseReal)) {
        recordFallback("cwd missing or outside workspace");
        return next();
      }

      const timeoutMs = parsed.timeoutMs ?? PWSH_FASTPATH_DEFAULT_TIMEOUT_MS;
      const raced = await runPlanWithAbort(
        classification.plan,
        baseCwd,
        rootReal,
        exec.signal,
        timeoutMs,
      );
      if (raced.kind === "aborted") {
        recordFallback("aborted");
        return next();
      }
      if (!raced.outcome.ok) {
        recordFallback(raced.outcome.reason);
        return next();
      }
      if (exec.signal?.aborted) {
        recordFallback("aborted");
        return next();
      }
      const value = buildPwshForegroundValue(baseCwd, raced.outcome.stdout, timeoutMs, {
        stderrText: raced.outcome.stderr,
        exitCode: raced.outcome.exitCode,
        signal: raced.outcome.signal,
      });
      stats.hits += 1;
      increment(stats.fastPathByPlan, classification.plan.kind);
      return {
        isError: false,
        value,
        content: [{ type: "text", text: raced.outcome.stdout }],
      };
    } catch (err) {
      options.warn?.("agent-fast pwsh fast path failed; falling back to real pwsh", err);
      recordFallback("internal error");
      return next();
    }
  };

  return { listener, stats };
}
