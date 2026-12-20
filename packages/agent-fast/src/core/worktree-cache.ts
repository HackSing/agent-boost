import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execBinaryAsync, withNonInteractiveGitEnv } from "../engine/utils/exec-utils.js";

export interface WorktreeIdentity {
  isGitRepo: boolean;
  gitCommonDir: string | null;
  gitDir: string | null;
  isLinkedWorktree: boolean;
  head: string | null;
  statusDigest: string | null;
  orcaWorktreeId: string | null;
}

export interface CachedSnapshotRecord {
  version: 2;
  host: string;
  orcaWorktreeId: string | null;
  workspaceDir: string;
  gitCommonDir: string | null;
  head: string | null;
  statusDigest: string | null;
  maxBytes: number;
  markdown: string;
  createdAt: number;
}

const DEFAULT_CACHE_TTL_MS = 15_000;

export function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_FAST_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return path.join(home, ".cache", "agent-fast", "worktree-snapshots");
}

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 20);
}

export async function detectWorktreeIdentity(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 500,
): Promise<WorktreeIdentity> {
  const orcaWorktreeId = env.ORCA_WORKTREE_ID?.trim() || null;
  const gitEnv = withNonInteractiveGitEnv(env);
  const revRes = await execBinaryAsync(
    "git",
    ["rev-parse", "--git-dir", "--git-common-dir", "HEAD"],
    { cwd: workspaceDir, timeoutMs, env: gitEnv },
  ).catch(() => null);

  if (!revRes || revRes.exitCode !== 0 || revRes.timedOut) {
    return {
      isGitRepo: false,
      gitCommonDir: null,
      gitDir: null,
      isLinkedWorktree: false,
      head: null,
      statusDigest: null,
      orcaWorktreeId,
    };
  }

  const lines = revRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rawGitDir = lines[0] ?? null;
  const rawCommonDir = lines[1] ?? null;
  const head = lines[2] ?? null;
  const gitDir = rawGitDir ? path.resolve(workspaceDir, rawGitDir) : null;
  const gitCommonDir = rawCommonDir ? path.resolve(workspaceDir, rawCommonDir) : null;
  const isLinkedWorktree = Boolean(gitDir && gitCommonDir && gitDir !== gitCommonDir);

  const statusRes = await execBinaryAsync(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=normal"],
    { cwd: workspaceDir, timeoutMs, env: gitEnv },
  ).catch(() => null);
  const statusDigest =
    statusRes && statusRes.exitCode === 0 && !statusRes.timedOut
      ? sha256Short(statusRes.stdout)
      : null;

  return {
    isGitRepo: true,
    gitCommonDir,
    gitDir,
    isLinkedWorktree,
    head,
    statusDigest,
    orcaWorktreeId,
  };
}

function cacheFilePath(
  cacheDir: string,
  workspaceDir: string,
  identity: WorktreeIdentity,
  host: string,
  maxBytes: number,
): string {
  const keySeed = JSON.stringify([
    2, identity.gitCommonDir, path.resolve(workspaceDir), host, identity.orcaWorktreeId, maxBytes,
  ]);
  return path.join(cacheDir, `${sha256Short(keySeed)}.json`);
}

export async function readCachedSnapshot(
  workspaceDir: string,
  identity: WorktreeIdentity,
  host: string,
  maxBytes: number,
  env: NodeJS.ProcessEnv = process.env,
  ttlMs = DEFAULT_CACHE_TTL_MS,
): Promise<CachedSnapshotRecord | null> {
  if (!identity.isGitRepo || !identity.head || !identity.statusDigest) {
    return null;
  }
  const filePath = cacheFilePath(resolveCacheDir(env), workspaceDir, identity, host, maxBytes);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CachedSnapshotRecord>;
    if (
      parsed.version !== 2 ||
      parsed.host !== host ||
      parsed.orcaWorktreeId !== identity.orcaWorktreeId ||
      parsed.workspaceDir !== path.resolve(workspaceDir) ||
      parsed.gitCommonDir !== identity.gitCommonDir ||
      parsed.head !== identity.head ||
      parsed.statusDigest !== identity.statusDigest ||
      parsed.maxBytes !== maxBytes ||
      typeof parsed.markdown !== "string" ||
      typeof parsed.createdAt !== "number"
    ) {
      return null;
    }
    if (Date.now() - parsed.createdAt > ttlMs) {
      return null;
    }
    return parsed as CachedSnapshotRecord;
  } catch {
    return null;
  }
}

export async function writeCachedSnapshot(
  workspaceDir: string,
  identity: WorktreeIdentity,
  host: string,
  maxBytes: number,
  markdown: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!identity.isGitRepo || !identity.head || !identity.statusDigest) {
    return;
  }
  const cacheDir = resolveCacheDir(env);
  const filePath = cacheFilePath(cacheDir, workspaceDir, identity, host, maxBytes);
  const record: CachedSnapshotRecord = {
    version: 2,
    host,
    orcaWorktreeId: identity.orcaWorktreeId,
    workspaceDir: path.resolve(workspaceDir),
    gitCommonDir: identity.gitCommonDir,
    head: identity.head,
    statusDigest: identity.statusDigest,
    maxBytes,
    markdown,
    createdAt: Date.now(),
  };
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(record), "utf8");
    await fs.rename(tmpPath, filePath);
  } catch {
    // Cache write failures must never break SessionStart hooks.
  }
}
