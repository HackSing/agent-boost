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
import { pathExists } from "./fs-helpers.js";

function orcaPaths(homeDir: string, env: NodeJS.ProcessEnv) {
  const appDataBase = env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
  const localAppDataBase = env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
  return {
    orcaDotDir: path.join(homeDir, ".orca"),
    agentHooksDir: path.join(homeDir, ".orca", "agent-hooks"),
    macAppSupportDir: path.join(homeDir, "Library", "Application Support", "orca"),
    macAppBundle: "/Applications/Orca.app",
    winAppDataDir: path.join(appDataBase, "orca"),
    winInstallDir: path.join(localAppDataBase, "Programs", "orca"),
  };
}

export const orcaAdapter: HostAdapter = {
  id: "orca",
  displayName: "Orca Multi-Agent Workbench",
  deliveryMode: "workbench",
  defaultTools: resolveToolsForHost("orca", "default"),
  budget: getBudgetPolicy("orca"),

  async detect(ctx: AdapterContext): Promise<HostDetection> {
    const p = orcaPaths(ctx.homeDir, ctx.env);
    const hasDotDir = await pathExists(p.orcaDotDir);
    const hasMacAppSupport =
      process.platform === "darwin" && (await pathExists(p.macAppSupportDir));
    const hasMacApp = process.platform === "darwin" && (await pathExists(p.macAppBundle));
    const checkWin = process.platform === "win32" || Boolean(ctx.env.APPDATA || ctx.env.LOCALAPPDATA);
    const hasWinAppData = checkWin && (await pathExists(p.winAppDataDir));
    const hasWinInstall = checkWin && (await pathExists(p.winInstallDir));
    const installed = Boolean(
      hasDotDir || hasMacAppSupport || hasMacApp || hasWinAppData || hasWinInstall,
    );

    const details: string[] = [];
    const hookedAgents: string[] = [];
    const hookCandidates: Array<[string, string[]]> = [
      ["antigravity", ["antigravity-hook.sh", "antigravity-hook.ps1", "antigravity-hook.cmd"]],
      ["claude", ["claude-hook.sh", "claude-hook.ps1", "claude-hook.cmd"]],
      ["codex", ["codex-hook.sh", "codex-hook.ps1", "codex-hook.cmd"]],
      ["qwen-code", ["qwen-code-hook.sh", "qwen-code-hook.ps1", "qwen-code-hook.cmd"]],
    ];
    for (const [label, files] of hookCandidates) {
      for (const file of files) {
        if (await pathExists(path.join(p.agentHooksDir, file))) {
          hookedAgents.push(label);
          break;
        }
      }
    }
    if (hookedAgents.length > 0) {
      details.push(`Orca agent hooks active for: ${hookedAgents.join(", ")}`);
    }
    if (hasWinAppData) {
      details.push(`Orca Windows data dir: ${p.winAppDataDir}`);
    }
    if (ctx.env.ORCA_WORKTREE_ID) {
      details.push(`Active ORCA_WORKTREE_ID: ${ctx.env.ORCA_WORKTREE_ID}`);
    }

    return {
      installed,
      configured: installed,
      configPaths: [p.orcaDotDir, p.macAppSupportDir, p.winAppDataDir],
      details,
      warnings: [],
    };
  },

  async plan(): Promise<InstallPlan> {
    return {
      host: "orca",
      deliveryMode: "workbench",
      tools: [],
      actions: [
        "Install the adapters for hosted agents (Antigravity, Claude Code, Codex, DSH, pi). Snapshot reuse requires a matching directory, host, Orca worktree ID and budget within the cache lifetime.",
      ],
      warnings: [],
    };
  },

  async install(): Promise<InstallOutcome> {
    return {
      host: "orca",
      status: "skipped",
      deliveryMode: "workbench",
      tools: [],
      changes: [
        "Orca is a workbench orchestrator; configure its hosted agents (antigravity, claude, codex, dsh, pi) instead.",
      ],
      warnings: [],
    };
  },

  async uninstall(): Promise<UninstallOutcome> {
    return { host: "orca", status: "not-installed", changes: [], warnings: [] };
  },

  async doctor(ctx: AdapterContext): Promise<DoctorResult> {
    const det = await this.detect(ctx);
    return {
      host: "orca",
      displayName: this.displayName,
      detected: det.installed,
      configured: det.installed,
      healthy: true,
      deliveryMode: this.deliveryMode,
      summary: det.installed
        ? "Detected (fresh snapshots can be reused for the same directory, host, Orca worktree ID and budget)"
        : "Not detected",
      details: det.details,
      warnings: det.warnings,
    };
  },
};
