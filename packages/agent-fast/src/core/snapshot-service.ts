import { attempt, count } from "../core/measure.js";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildWorkspaceSnapshot,
  detectOversizedWorkspaceRuleFiles,
  formatRuleLimitNotice,
} from "../engine/utils/snapshot.js";
import { truncateWithByteNotice } from "../engine/utils/output-filter.js";
import type { HostId } from "../types/adapter.js";
import { getBudgetPolicy } from "./budget.js";
import {
  detectWorktreeIdentity,
  readCachedSnapshot,
  writeCachedSnapshot,
  type WorktreeIdentity,
} from "./worktree-cache.js";

export interface GenerateSnapshotOptions {
  workspaceDir: string;
  host?: HostId | "generic";
  maxBytes?: number;
  useCache?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SnapshotResult {
  ok: boolean;
  workspaceDir: string;
  markdown: string;
  bytes: number;
  cacheHit: boolean;
  elapsedMs: number;
  worktree: WorktreeIdentity;
}

function rebrandSnapshotHeader(
  rawSnapshot: string,
  identity: WorktreeIdentity,
): string {
  let out = rawSnapshot.replace(
    /^\[agy-fast startup snapshot\]/,
    "[agent-fast startup snapshot]",
  );
  if (identity.isLinkedWorktree || identity.orcaWorktreeId) {
    const tags: string[] = [];
    if (identity.isLinkedWorktree && identity.gitCommonDir) {
      tags.push(
        `linked-worktree (shared repo: ${path.dirname(identity.gitCommonDir)})`,
      );
    }
    if (identity.orcaWorktreeId) {
      tags.push(`orca-worktree=${identity.orcaWorktreeId}`);
    }
    const nl = out.indexOf("\n");
    if (nl > 0) {
      out = `${out.slice(0, nl)}\nWorktree: ${tags.join(" | ")}${out.slice(nl)}`;
    }
  }
  return out;
}

export async function generateWorkspaceSnapshot(
  options: GenerateSnapshotOptions,
): Promise<SnapshotResult> {
  return attempt(
    options.host ?? "generic",
    path.resolve(options.workspaceDir),
    "snapshot",
    {},
    async () => {
      const result = await snapshot(options);
      count("outputBytes", result.bytes);
      if (
        options.useCache !== false &&
        result.worktree.isGitRepo &&
        result.worktree.head &&
        result.worktree.statusDigest
      )
        count("cacheLookup");
      if (result.cacheHit) count("cacheHit");
      return result;
    },
  );
}
async function snapshot(
  options: GenerateSnapshotOptions,
): Promise<SnapshotResult> {
  const start = performance.now();
  const env = options.env ?? process.env;
  const host = options.host ?? "generic";
  const policy = getBudgetPolicy(host);
  const maxBytes = options.maxBytes ?? policy.snapshotMaxBytes;
  const workspaceDir = path.resolve(options.workspaceDir);
  const useCache = options.useCache !== false;

  const identity = await detectWorktreeIdentity(workspaceDir, env);

  if (useCache) {
    const cached = await readCachedSnapshot(
      workspaceDir,
      identity,
      host,
      maxBytes,
      env,
    );
    if (cached) {
      return {
        ok: true,
        workspaceDir,
        markdown: cached.markdown,
        bytes: Buffer.byteLength(cached.markdown, "utf8"),
        cacheHit: true,
        elapsedMs: Math.round(performance.now() - start),
        worktree: identity,
      };
    }
  }

  const [rawSnapshot, oversizedRules] = await Promise.all([
    buildWorkspaceSnapshot(workspaceDir, {
      maxChars: maxBytes,
      maxBytes,
      gitTimeoutMs: 800,
    }),
    host === "antigravity"
      ? detectOversizedWorkspaceRuleFiles(workspaceDir).catch(() => [])
      : Promise.resolve([]),
  ]);

  if (!rawSnapshot) {
    return {
      ok: false,
      workspaceDir,
      markdown: "",
      bytes: 0,
      cacheHit: false,
      elapsedMs: Math.round(performance.now() - start),
      worktree: identity,
    };
  }

  let markdown = rebrandSnapshotHeader(rawSnapshot, identity);
  const ruleNotice =
    host === "antigravity" ? formatRuleLimitNotice(oversizedRules) : null;
  if (ruleNotice) {
    markdown = `${markdown}\n${ruleNotice}`;
  }
  if (Buffer.byteLength(markdown, "utf8") > maxBytes) {
    markdown = truncateWithByteNotice(markdown, maxBytes);
  }

  if (useCache) {
    await writeCachedSnapshot(
      workspaceDir,
      identity,
      host,
      maxBytes,
      markdown,
      env,
    );
  }

  return {
    ok: true,
    workspaceDir,
    markdown,
    bytes: Buffer.byteLength(markdown, "utf8"),
    cacheHit: false,
    elapsedMs: Math.round(performance.now() - start),
    worktree: identity,
  };
}
