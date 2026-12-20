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
  UninstallOutcome,
} from "../types/adapter.js";
import {
  buildRoutingRulesMarkdown,
  findExecutable,
  hasMarkedBlock,
  pathExists,
  readJsonFileSafe,
  requireObject,
  removeMarkedBlock,
  upsertMarkedBlock,
  writeJsonFileAtomic,
} from "./fs-helpers.js";

const CLAUDE_HOOK_MARKER = "agent-fast-session-start";

function claudePaths(homeDir: string) {
  const dir = path.join(homeDir, ".claude");
  return {
    dir,
    claudeJson: path.join(homeDir, ".claude.json"),
    settingsJson: path.join(dir, "settings.json"),
    claudeMd: path.join(dir, "CLAUDE.md"),
  };
}

export function buildClaudeHookCommand(hookBridgePath: string): string {
  return `node "${hookBridgePath}" session-start --host claude --tag ${CLAUDE_HOOK_MARKER}`;
}

function isAgentFastHookEntry(entry: unknown): boolean {
  const obj = entry as { command?: unknown; hooks?: Array<{ command?: unknown }> };
  return managedCommand("claude", obj?.command) ||
    (Array.isArray(obj?.hooks) && obj.hooks.some(h => managedCommand("claude", h?.command)));
}

async function readClaudeFiles(p: ReturnType<typeof claudePaths>) {
  const config = (await readJsonFileSafe(p.claudeJson)) ?? {};
  const servers = requireObject(config.mcpServers === undefined ? {} : config.mcpServers, p.claudeJson + ": mcpServers");
  if ("agent-fast" in servers) {
    const server = requireObject(servers["agent-fast"], p.claudeJson);
    const args = server.args;
    if (server.command !== "node" || server.type !== "stdio" || !Array.isArray(args)
      || args.length !== 5 || typeof args[0] !== "string" || !/[\\/]mcp-server\.mjs$/.test(args[0])
      || args[1] !== "--host" || args[2] !== "claude" || args[3] !== "--tools"
      || Object.keys(server).some(key => !["command", "type", "args"].includes(key))) {
      throw new Error(`${p.claudeJson}: unmanaged mcpServers.agent-fast; refusing to overwrite or remove`);
    }
  }
  const settings = (await readJsonFileSafe(p.settingsJson)) ?? {};
  await hasMarkedBlock(p.claudeMd);
  return { config, servers, settings };
}

export const claudeAdapter: HostAdapter = {
  id: "claude",
  displayName: "Claude Code",
  deliveryMode: "mcp-trimmed",
  defaultTools: resolveToolsForHost("claude", "default"),
  budget: getBudgetPolicy("claude"),

  async detect(ctx: AdapterContext): Promise<HostDetection> {
    const p = claudePaths(ctx.homeDir);
    const bin = await findExecutable("claude", ctx.env);
    const hasDir = await pathExists(p.dir);
    const installed = Boolean(bin || hasDir);

    const claudeJson = await readJsonFileSafe<Record<string, unknown>>(p.claudeJson);
    const mcpServers = (claudeJson?.mcpServers as Record<string, unknown> | undefined) ?? {};
    const hasMcp = Boolean(mcpServers["agent-fast"]);

    const settings = await readJsonFileSafe<Record<string, unknown>>(p.settingsJson);
    const hooks = (settings?.hooks as Record<string, unknown[]> | undefined) ?? {};
    const sessionStartHooks = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
    const hasHook = sessionStartHooks.some(isAgentFastHookEntry);
    const hasRules = await hasMarkedBlock(p.claudeMd);

    const details: string[] = [];
    if (bin) details.push(`claude binary: ${bin}`);
    if (hasMcp) details.push(`MCP registered in ${p.claudeJson}`);
    if (hasHook) details.push(`SessionStart hook registered in ${p.settingsJson}`);
    if (hasRules) details.push(`Routing rules block in ${p.claudeMd}`);

    return {
      installed,
      configured: hasMcp && hasHook,
      binaryPath: bin,
      configPaths: [p.claudeJson, p.settingsJson, p.claudeMd],
      details,
      warnings: [],
    };
  },

  async plan(ctx: AdapterContext, opts: InstallOptions): Promise<InstallPlan> {
    const p = claudePaths(ctx.homeDir);
    const tools = resolveToolsForHost("claude", opts.profile);
    return {
      host: "claude",
      deliveryMode: "mcp-trimmed",
      tools,
      actions: [
        `Register trimmed MCP server 'agent-fast' (${tools.join(", ")}) in ${p.claudeJson}`,
        `Install SessionStart snapshot hook (hookSpecificOutput format) in ${p.settingsJson}`,
        `Upsert concise routing rules block in ${p.claudeMd}`,
      ],
      warnings: [],
    };
  },

  async install(ctx: AdapterContext, opts: InstallOptions): Promise<InstallOutcome> {
    const p = claudePaths(ctx.homeDir);
    const plan = await this.plan(ctx, opts);
    if (opts.dryRun) {
      return {
        host: "claude",
        status: "dry-run",
        deliveryMode: "mcp-trimmed",
        tools: plan.tools,
        changes: plan.actions,
        warnings: plan.warnings,
      };
    }

    const changes: string[] = [];
    const mcpServerPath = path.join(ctx.distDir, "mcp-server.mjs");
    const hookBridgePath = path.join(ctx.distDir, "hook-bridge.mjs");

    const { config: claudeJson, servers: mcpServers, settings } = await readClaudeFiles(p);
    editSessionStart(settings, p.settingsJson, "claude", buildClaudeHookCommand(hookBridgePath));
    mcpServers["agent-fast"] = {
      type: "stdio",
      command: "node",
      args: [mcpServerPath, "--host", "claude", "--tools", plan.tools.join(",")],
    };
    claudeJson.mcpServers = mcpServers;
    await writeJsonFileAtomic(p.claudeJson, claudeJson);
    changes.push(`Updated mcpServers["agent-fast"] in ${p.claudeJson}`);

    await writeJsonFileAtomic(p.settingsJson, settings);
    changes.push(`Updated SessionStart hook in ${p.settingsJson}`);

    // 3. Upsert compact routing rules into ~/.claude/CLAUDE.md
    await upsertMarkedBlock(p.claudeMd, buildRoutingRulesMarkdown("claude", plan.tools));
    changes.push(`Updated managed routing block in ${p.claudeMd}`);

    return {
      host: "claude",
      status: "installed",
      deliveryMode: "mcp-trimmed",
      tools: plan.tools,
      changes,
      warnings: [],
    };
  },

  async uninstall(ctx: AdapterContext, opts: { dryRun: boolean }): Promise<UninstallOutcome> {
    const p = claudePaths(ctx.homeDir);
    const changes: string[] = [];

    const { config, servers, settings } = await readClaudeFiles(p);
    const hook = editSessionStart(settings, p.settingsJson, "claude");
    if ("agent-fast" in servers) {
      changes.push(`Remove mcpServers["agent-fast"] from ${p.claudeJson}`);
      delete servers["agent-fast"];
      if (!opts.dryRun) await writeJsonFileAtomic(p.claudeJson, config);
    }
    if (hook.found) {
      changes.push(`Remove agent-fast SessionStart hook from ${p.settingsJson}`);
      if (!opts.dryRun) await writeJsonFileAtomic(p.settingsJson, settings);
    }

    const rulesRemoved = await removeMarkedBlock(p.claudeMd, { dryRun: opts.dryRun });
    if (rulesRemoved.changed) {
      changes.push(`Remove managed routing block from ${p.claudeMd}`);
    }

    if (changes.length === 0) {
      return { host: "claude", status: "not-installed", changes: [], warnings: [] };
    }
    return {
      host: "claude",
      status: opts.dryRun ? "dry-run" : "uninstalled",
      changes,
      warnings: [],
    };
  },

  async doctor(ctx: AdapterContext): Promise<DoctorResult> {
    const det = await this.detect(ctx);
    return {
      host: "claude",
      displayName: this.displayName,
      detected: det.installed,
      configured: det.configured,
      healthy: det.configured || !det.installed,
      deliveryMode: this.deliveryMode,
      summary: det.configured
        ? "Configured (trimmed MCP + SessionStart hook + CLAUDE.md rules)"
        : det.installed
          ? "Detected (not yet configured)"
          : "Not detected",
      details: det.details,
      warnings: det.warnings,
    };
  },
};
