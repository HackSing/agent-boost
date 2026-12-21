import fs from "node:fs";
import path from "node:path";
import { isHomeOrSystemRoot } from "../engine/utils/snapshot.js";
import { resolveSessionWorkspaceDir } from "../engine/utils/session-workspace.js";
import { generateWorkspaceSnapshot } from "../core/snapshot-service.js";
import type { HookHostId, HostId } from "../types/adapter.js";

export interface HookIo {
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface HookPayload extends Record<string, unknown> {
  cwd?: unknown;
  workspaceDir?: unknown;
  workspace_dir?: unknown;
  rootPath?: unknown;
  workspacePaths?: unknown;
  workspace_paths?: unknown;
  workspaceRoots?: unknown;
  workspace_roots?: unknown;
}

export function parseHookHost(raw: string | undefined): HookHostId {
  const v = (raw ?? "raw").trim().toLowerCase();
  if (v === "antigravity" || v === "claude" || v === "codex" || v === "pi" || v === "raw") {
    return v;
  }
  throw new Error(
    `Unsupported hook host "${raw}". Expected: antigravity | claude | codex | pi | raw.`,
  );
}

export function readHookStdin(
  stream: NodeJS.ReadableStream & { isTTY?: boolean },
  timeoutMs = 500,
): Promise<string> {
  if (stream.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onEnd);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onEnd);
  });
}

async function isUsableWorkspaceDir(candidate: string): Promise<boolean> {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  if (await isHomeOrSystemRoot(candidate)) return false;
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveHookWorkspaceDir(
  payload: HookPayload,
  env: NodeJS.ProcessEnv,
  fallbackCwd: string,
  pluginRoot: string,
): Promise<string | null> {
  const directCandidates = [
    payload.workspaceDir,
    payload.workspace_dir,
    payload.rootPath,
    payload.cwd,
  ];
  for (const item of directCandidates) {
    if (typeof item === "string" && item.trim()) {
      const resolved = path.resolve(item.trim());
      if (await isUsableWorkspaceDir(resolved)) return resolved;
    }
  }
  const fromSession = await resolveSessionWorkspaceDir(payload, pluginRoot, env);
  if (fromSession && (await isUsableWorkspaceDir(fromSession))) {
    return fromSession;
  }
  const resolvedFallback = path.resolve(fallbackCwd);
  return (await isUsableWorkspaceDir(resolvedFallback)) ? resolvedFallback : null;
}

export function formatSessionStartOutput(
  host: HookHostId,
  markdown: string,
  meta: { workspaceDir: string; bytes: number; cacheHit: boolean; elapsedMs: number },
): string {
  if (!markdown) {
    return host === "raw" ? "" : "{}\n";
  }
  if (host === "antigravity") {
    return `${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: markdown,
          },
        },
      ],
    })}\n`;
  }
  if (host === "claude" || host === "codex") {
    return `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: markdown,
      },
    })}\n`;
  }
  if (host === "pi") {
    return `${JSON.stringify({
      snapshot: markdown,
      workspaceDir: meta.workspaceDir,
      bytes: meta.bytes,
      cacheHit: meta.cacheHit,
      elapsedMs: meta.elapsedMs,
    })}\n`;
  }
  return markdown.endsWith("\n") ? markdown : `${markdown}\n`;
}

export async function runHookSessionStart(
  argv: readonly string[],
  io: HookIo = {},
): Promise<number> {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const defaultCwd = io.cwd ?? process.cwd();

  let host: HookHostId = "raw";
  let cwdOverride: string | undefined;
  let noCache = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) {
      host = parseHookHost(argv[++i]);
    } else if (arg.startsWith("--host=")) {
      host = parseHookHost(arg.slice("--host=".length));
    } else if (arg === "--cwd" && argv[i + 1]) {
      cwdOverride = argv[++i];
    } else if (arg.startsWith("--cwd=")) {
      cwdOverride = arg.slice("--cwd=".length);
    } else if (arg === "--no-cache") {
      noCache = true;
    } else if (arg === "--tag" && argv[i + 1]) {
      i++; // Cross-platform marker flag for identifying managed hooks without shell comments
    } else if (arg.startsWith("--tag=")) {
      // Cross-platform marker flag
    } else if (arg === "-h" || arg === "--help") {
      stdout.write(
        "Usage: agent-fast hook session-start --host <antigravity|claude|codex|pi|raw> [--cwd <dir>] [--no-cache] [--tag <id>]\n",
      );
      return 0;
    } else {
      stderr.write(`Unknown hook option: ${arg}\n`);
      return 1;
    }
  }

  let payload: HookPayload = {};
  try {
    const raw = (await readHookStdin(stdin)).trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as HookPayload;
      }
    }
  } catch {
    payload = {};
  }

  const workspaceDir = cwdOverride
    ? path.resolve(cwdOverride)
    : await resolveHookWorkspaceDir(payload, env, defaultCwd, defaultCwd);

  if (!workspaceDir) {
    stdout.write(host === "raw" ? "" : "{}\n");
    return 0;
  }

  const budgetHost: HostId | "generic" = host === "raw" ? "generic" : host;
  const result = await generateWorkspaceSnapshot({
    workspaceDir,
    host: budgetHost,
    useCache: !noCache,
    env,
  });

  if (!result.ok) {
    stdout.write(host === "raw" ? "" : "{}\n");
    return 0;
  }

  stdout.write(
    formatSessionStartOutput(host, result.markdown, {
      workspaceDir: result.workspaceDir,
      bytes: result.bytes,
      cacheHit: result.cacheHit,
      elapsedMs: result.elapsedMs,
    }),
  );
  return 0;
}
