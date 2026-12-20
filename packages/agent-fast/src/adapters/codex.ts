import { checkCodexConfig } from "./codex-config.js";
import { editSessionStart, managedCommand } from "./session-start.js";
import path from "node:path";
import { getBudgetPolicy, resolveToolsForHost } from "../core/budget.js";
import type {
  AdapterContext,
  DoctorResult,
  HostAdapter,
  HostDetection,
  InstallOptions,
  InstallOutcome,
  InstallPlan,
  ToolName,
  UninstallOutcome,
} from "../types/adapter.js";
import {
  CODEX_TRUST_GUIDANCE,
  buildManagedHooksStateToml,
  codexHookStateKeys,
  findCodexBinary,
  parseHooksState,
  queryCodexHookTrust,
  removeManagedHooksState,
} from "./codex-hook-trust.js";
import {
  applyMarkedBlockRemoval,
  applyMarkedBlockUpsert,
  buildRoutingRulesMarkdown,
  hasMarkedBlock,
  pathExists,
  readJsonFileSafe,
  readTextFileSafe,
  removeMarkedBlock,
  upsertMarkedBlock,
  writeJsonFileAtomic,
  writeTextFileAtomic,
} from "./fs-helpers.js";

const CODEX_HOOK_MARKER = "agent-fast-codex-session-start";
const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/i;

function codexPaths(homeDir: string) {
  const dir = path.join(homeDir, ".codex");
  return {
    dir,
    configToml: path.join(dir, "config.toml"),
    hooksJson: path.join(dir, "hooks.json"),
    agentsMd: path.join(dir, "AGENTS.md"),
  };
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildCodexMcpToml(mcpServerPath: string, tools: readonly ToolName[]): string {
  const args = [mcpServerPath, "--host", "codex", "--tools", tools.join(",")];
  const argsToml = args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  return [
    `[mcp_servers.agent-fast]`,
    `command = "node"`,
    `args = [${argsToml}]`,
  ].join("\n");
}

export function buildCodexHookCommand(hookBridgePath: string): string {
  return `node "${hookBridgePath}" session-start --host codex --tag ${CODEX_HOOK_MARKER}`;
}

function isCodexAgentFastHook(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const obj = entry as { command?: unknown; hooks?: Array<{ command?: unknown }> };
  return managedCommand("codex", obj.command) ||
    (Array.isArray(obj.hooks) && obj.hooks.some(h => managedCommand("codex", h?.command)));
}

type CodexTrustStatus =
  | "trusted"
  | "modified"
  | "untrusted"
  | "disabled"
  | "unverified"
  | "not-configured";

interface CodexInspection {
  paths: ReturnType<typeof codexPaths>;
  binaryPath?: string;
  binarySource?: string;
  hasMcp: boolean;
  hasHook: boolean;
  hasRules: boolean;
  installed: boolean;
  configured: boolean;
  managedGroupIndexes: number[];
  hooksJsonText: string | null;
  configTomlText: string;
  trustStatus: CodexTrustStatus;
  trustDetail?: string;
  details: string[];
  warnings: string[];
}

function regularFileHash(hash: string | undefined): string | undefined {
  return hash && SHA256_HASH_RE.test(hash) ? hash : undefined;
}

async function inspectCodex(ctx: AdapterContext): Promise<CodexInspection> {
  const p = codexPaths(ctx.homeDir);
  const configTomlText = (await readTextFileSafe(p.configToml)) ?? "";
  const binary = await findCodexBinary(ctx.env, ctx.homeDir, configTomlText);
  const hasDir = await pathExists(p.dir);
  const hasMcp = await hasMarkedBlock(p.configToml, { style: "hash" });
  const hooksJsonText = await readTextFileSafe(p.hooksJson);
  const hooksDoc = await readJsonFileSafe<Record<string, unknown>>(p.hooksJson);
  const hooksMap = (hooksDoc?.hooks as Record<string, unknown[]> | undefined) ?? {};
  const sessionStartList = Array.isArray(hooksMap.SessionStart) ? hooksMap.SessionStart : [];
  const managedGroupIndexes: number[] = [];
  sessionStartList.forEach((entry, index) => {
    if (isCodexAgentFastHook(entry)) managedGroupIndexes.push(index);
  });
  const hasHook = managedGroupIndexes.length > 0;
  const hasRules = await hasMarkedBlock(p.agentsMd);

  const details: string[] = [];
  const warnings: string[] = [];
  if (binary) {
    details.push(
      `codex binary: ${binary.path}${binary.source ? ` (${binary.source})` : ""}`,
    );
  }
  if (hasMcp) details.push(`MCP block in ${p.configToml}`);
  if (hasHook) details.push(`SessionStart hook in ${p.hooksJson}`);
  if (hasRules) details.push(`Routing rules block in ${p.agentsMd}`);

  let trustStatus: CodexTrustStatus = "not-configured";
  let trustDetail: string | undefined;
  if (hasHook && hooksJsonText !== null) {
    const query = await queryCodexHookTrust({
      env: ctx.env,
      homeDir: ctx.homeDir,
      hooksJsonPath: p.hooksJson,
      hooksJsonText,
      configTomlText,
    });
    const groupIndex = query.ok ? query.groupIndex : managedGroupIndexes[0]!;
    const eventKey = query.ok ? query.eventKey : "session_start";
    const group = sessionStartList[groupIndex] as { hooks?: unknown[] };
    const fallbackIndex = Array.isArray(group?.hooks) ? group.hooks.findIndex(isCodexAgentFastHook) : 0;
    const hookIndex = query.ok ? query.hookIndex : Math.max(0, fallbackIndex);
    const stateEntries = parseHooksState(configTomlText);
    const keys = codexHookStateKeys(p.hooksJson, eventKey, groupIndex, hookIndex);
    const primaryKey = keys[0]!;
    const primaryEntry = stateEntries.find((entry) => entry.key === primaryKey);

    if (query.ok) {
      if (!primaryEntry) {
        trustStatus = "untrusted";
        trustDetail = `SessionStart hook trust: untrusted (missing [hooks.state] entry for ${primaryKey})`;
      } else if (primaryEntry.enabled === false) {
        trustStatus = "disabled";
        trustDetail = `SessionStart hook trust: disabled ([hooks.state] enabled = false for ${primaryKey})`;
      } else if (primaryEntry.trustedHash !== query.currentHash) {
        trustStatus = "modified";
        trustDetail = `SessionStart hook trust: modified/stale hash (expected ${query.currentHash}, found ${primaryEntry.trustedHash ?? "none"})`;
      } else {
        trustStatus = "trusted";
        trustDetail = `SessionStart hook trust: trusted (${query.currentHash} matches [hooks.state] key ${primaryKey})`;
      }
    } else if (!primaryEntry) {
      trustStatus = "untrusted";
      trustDetail = `SessionStart hook trust: untrusted (missing [hooks.state] entry for ${primaryKey}; ${query.reason})`;
    } else if (primaryEntry.enabled === false) {
      trustStatus = "disabled";
      trustDetail = `SessionStart hook trust: disabled ([hooks.state] enabled = false for ${primaryKey})`;
    } else if (!regularFileHash(primaryEntry.trustedHash)) {
      trustStatus = "untrusted";
      trustDetail = `SessionStart hook trust: untrusted (invalid or missing trusted_hash in [hooks.state] for ${primaryKey})`;
    } else {
      trustStatus = "unverified";
      trustDetail = `SessionStart hook trust: present in [hooks.state] but hash could not be verified (${query.reason})`;
    }

    details.push(trustDetail);
    if (
      trustStatus === "untrusted" ||
      trustStatus === "modified"
    ) {
      warnings.push(
        `${trustDetail}. Codex will skip the agent-fast SessionStart hook until trust is fixed. ${CODEX_TRUST_GUIDANCE}`,
      );
    } else if (trustStatus === "disabled") {
      warnings.push(`${trustDetail}. Reinstall preserves this setting. Enable the hook in Codex only if intended.`);
    } else if (trustStatus === "unverified") {
      warnings.push(
        `${trustDetail}. Re-run doctor or install once the Codex CLI is available to verify hook trust.`,
      );
    }
  }

  const installed = Boolean(binary || hasDir);
  const configured = hasMcp && hasHook;
  return {
    paths: p,
    binaryPath: binary?.path,
    binarySource: binary?.source,
    hasMcp,
    hasHook,
    hasRules,
    installed,
    configured,
    managedGroupIndexes,
    hooksJsonText,
    configTomlText,
    trustStatus,
    trustDetail,
    details,
    warnings,
  };
}

export const codexAdapter: HostAdapter = {
  id: "codex",
  displayName: "OpenAI Codex CLI",
  deliveryMode: "mcp-trimmed",
  defaultTools: resolveToolsForHost("codex", "default"),
  budget: getBudgetPolicy("codex"),

  async detect(ctx: AdapterContext): Promise<HostDetection> {
    const info = await inspectCodex(ctx);
    return {
      installed: info.installed,
      configured: info.configured,
      binaryPath: info.binaryPath,
      configPaths: [info.paths.configToml, info.paths.hooksJson, info.paths.agentsMd],
      details: info.details,
      warnings: info.warnings,
    };
  },

  async plan(ctx: AdapterContext, opts: InstallOptions): Promise<InstallPlan> {
    const p = codexPaths(ctx.homeDir);
    const tools = resolveToolsForHost("codex", opts.profile);
    return {
      host: "codex",
      deliveryMode: "mcp-trimmed",
      tools,
      actions: [
        `Upsert trimmed [mcp_servers.agent-fast] (${tools.join(", ")}) in ${p.configToml}`,
        `Install SessionStart snapshot hook in ${p.hooksJson}`,
        `Record Codex hooks.state trust for the SessionStart hook in ${p.configToml} via hooks/list when Codex is available`,
        `Upsert concise routing rules block in ${p.agentsMd}`,
      ],
      warnings: [],
    };
  },

  async install(ctx: AdapterContext, opts: InstallOptions): Promise<InstallOutcome> {
    const p = codexPaths(ctx.homeDir);
    const plan = await this.plan(ctx, opts);
    if (opts.dryRun) {
      return {
        host: "codex",
        status: "dry-run",
        deliveryMode: "mcp-trimmed",
        tools: plan.tools,
        changes: plan.actions,
        warnings: plan.warnings,
      };
    }

    const changes: string[] = [];
    const warnings: string[] = [];
    const mcpServerPath = path.join(ctx.distDir, "mcp-server.mjs");
    const hookBridgePath = path.join(ctx.distDir, "hook-bridge.mjs");

    // 1. Upsert SessionStart hook in ~/.codex/hooks.json.
    const originalHooksText = await readTextFileSafe(p.hooksJson);
    const hooksDoc = (await readJsonFileSafe<Record<string, unknown>>(p.hooksJson)) ?? {};
    const beforeEdit = JSON.stringify(hooksDoc);
    const position = editSessionStart(hooksDoc, p.hooksJson, "codex", buildCodexHookCommand(hookBridgePath));
    const { groupIndex: newIndex, hookIndex } = position;
    const nextHooksText = `${JSON.stringify(hooksDoc, null, 2)}\n`;
    const {
      text: originalConfigText, disabled, priorHash: savedHash, hasLegacy, validateDraft,
    } = await checkCodexConfig(p, position, false);

    // hooks/list reads an isolated copy, so validation requires no live writes.
    const trustQuery = await queryCodexHookTrust({
      env: ctx.env,
      homeDir: ctx.homeDir,
      hooksJsonPath: p.hooksJson,
      hooksJsonText: nextHooksText,
      configTomlText: originalConfigText,
      expectedCommand: buildCodexHookCommand(hookBridgePath),
    });

    let trustToml = "";
    let trustChangeNote = "";
    if (trustQuery.ok) {
      if (trustQuery.groupIndex !== newIndex || trustQuery.hookIndex !== hookIndex ||
        trustQuery.eventKey !== "session_start") {
        throw new Error(`${p.hooksJson}: hooks/list reported a different SessionStart index; refusing trust`);
      }
      trustToml = buildManagedHooksStateToml({
        hooksJsonPath: p.hooksJson,
        eventKey: trustQuery.eventKey,
        groupIndex: trustQuery.groupIndex,
        hookIndex: trustQuery.hookIndex,
        currentHash: trustQuery.currentHash,
        enabled: !disabled,
      });
      trustChangeNote = ` and hooks.state trust (${trustQuery.eventKey}:${trustQuery.groupIndex}:${trustQuery.hookIndex})`;
    } else {
      // Reuse trust only if the exact hook and index are unchanged.
      const unchanged = position.found && beforeEdit === JSON.stringify(hooksDoc);
      const priorHash = unchanged ? regularFileHash(savedHash) : undefined;
      if (disabled && !priorHash) {
        throw new Error(`${p.configToml}: cannot safely migrate disabled SessionStart without hooks/list; no changes made`);
      }
      if (priorHash) {
        trustToml = buildManagedHooksStateToml({
          hooksJsonPath: p.hooksJson,
          eventKey: "session_start",
          groupIndex: newIndex,
          hookIndex,
          currentHash: priorHash,
          enabled: !disabled,
        });
        trustChangeNote = " (kept existing hooks.state trust; hash not re-verified)";
        warnings.push(
          `Codex hook trust could not be re-verified automatically (${trustQuery.reason}); kept the existing hooks.state entry for the SessionStart hook without recomputing its hash.`,
        );
      } else {
        warnings.push(
          `Codex hook trust could not be determined automatically (${trustQuery.reason}). The SessionStart hook is installed but Codex will skip it until trusted. ${CODEX_TRUST_GUIDANCE}`,
        );
      }
    }

    // 3. Rewrite the marked config.toml block (MCP + managed hooks.state entries),
    // after removing stale unmarked managed state sections outside the block.
    const cleanup = hasLegacy ? removeManagedHooksState(originalConfigText, {
      hooksJsonPath: p.hooksJson,
      managedIndexes: [newIndex],
      eventKey: "session_start",
      hookIndex,
      protectMarker: { style: "hash", tag: "agent-fast" },
    }) : { text: originalConfigText, removedKeys: [] };
    const mcpToml = buildCodexMcpToml(mcpServerPath, plan.tools);
    const blockBody = trustToml ? `${mcpToml}\n\n${trustToml}` : mcpToml;
    const desiredConfigText = applyMarkedBlockUpsert(cleanup.text, blockBody, {
      style: "hash",
    });
    validateDraft(desiredConfigText, cleanup.removedKeys);
    if (disabled) warnings.push("SessionStart remains disabled by user configuration.");
    if (cleanup.removedKeys.length > 0) {
      changes.push(
        `Removed ${cleanup.removedKeys.length} stale managed hooks.state entr${
          cleanup.removedKeys.length === 1 ? "y" : "ies"
        } from ${p.configToml}`,
      );
    }
    // The external trust probe may take seconds. Never commit a stale draft.
    if (await readTextFileSafe(p.hooksJson) !== originalHooksText ||
        (await readTextFileSafe(p.configToml) ?? "") !== originalConfigText) {
      throw new Error(`${p.dir}: configuration changed during hooks/list; retry installation`);
    }
    await hasMarkedBlock(p.agentsMd);
    if (originalHooksText !== nextHooksText) {
      await writeJsonFileAtomic(p.hooksJson, hooksDoc);
      changes.push(`Updated SessionStart hook in ${p.hooksJson}`);
    }
    if (desiredConfigText !== originalConfigText) {
      await writeTextFileAtomic(p.configToml, desiredConfigText);
      changes.push(
        `Updated [mcp_servers.agent-fast]${trustChangeNote} in ${p.configToml}`,
      );
    }

    // 4. Upsert compact routing rules in ~/.codex/AGENTS.md.
    const rulesResult = await upsertMarkedBlock(
      p.agentsMd,
      buildRoutingRulesMarkdown("codex", plan.tools),
    );
    if (rulesResult.changed) {
      changes.push(`Updated managed routing block in ${p.agentsMd}`);
    }

    return {
      host: "codex",
      status: "installed",
      deliveryMode: "mcp-trimmed",
      tools: plan.tools,
      changes,
      warnings,
    };
  },

  async uninstall(ctx: AdapterContext, opts: { dryRun: boolean }): Promise<UninstallOutcome> {
    const p = codexPaths(ctx.homeDir);
    const changes: string[] = [];

    const hooksDoc = (await readJsonFileSafe(p.hooksJson)) ?? {};
    const position = editSessionStart(hooksDoc, p.hooksJson, "codex");
    const { text: original, validateDraft } = await checkCodexConfig(p, position, true);
    const removed = applyMarkedBlockRemoval(original, { style: "hash" });
    validateDraft(removed.text);
    // Drop managed trust before any other handler can occupy its index.
    if (removed.changed) {
      changes.push(`Remove [mcp_servers.agent-fast] block from ${p.configToml}`);
      if (!opts.dryRun) await writeTextFileAtomic(p.configToml, removed.text);
    }
    if (position.found) {
      changes.push(`Remove agent-fast SessionStart hook from ${p.hooksJson}`);
      if (!opts.dryRun) await writeJsonFileAtomic(p.hooksJson, hooksDoc);
    }

    const rulesRemoved = await removeMarkedBlock(p.agentsMd, { dryRun: opts.dryRun });
    if (rulesRemoved.changed) {
      changes.push(`Remove managed routing block from ${p.agentsMd}`);
    }

    if (changes.length === 0) {
      return { host: "codex", status: "not-installed", changes: [], warnings: [] };
    }
    return {
      host: "codex",
      status: opts.dryRun ? "dry-run" : "uninstalled",
      changes,
      warnings: [],
    };
  },

  async doctor(ctx: AdapterContext): Promise<DoctorResult> {
    const info = await inspectCodex(ctx);
    const trustOk =
      info.trustStatus === "trusted" || info.trustStatus === "unverified";
    const healthy = info.configured ? trustOk : !info.installed;
    const trustSuffix =
      info.trustStatus === "trusted"
        ? "trusted SessionStart hook"
        : info.trustStatus === "unverified"
          ? "SessionStart hook (trust present, unverified)"
          : info.trustStatus === "not-configured"
            ? "SessionStart hook"
            : "SessionStart hook (hook trust needs attention)";
    return {
      host: "codex",
      displayName: this.displayName,
      detected: info.installed,
      configured: info.configured,
      healthy,
      deliveryMode: this.deliveryMode,
      summary: info.configured
        ? `Configured (trimmed MCP + ${trustSuffix} + AGENTS.md rules)`
        : info.installed
          ? "Detected (not yet configured)"
          : "Not detected",
      details: info.details,
      warnings: info.warnings,
    };
  },
};
