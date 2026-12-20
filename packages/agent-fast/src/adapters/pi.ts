import { promises as fs } from "node:fs";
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
  investigationRoute,
  findExecutable,
  pathExists,
  readTextFileSafe,
  writeTextFileAtomic,
} from "./fs-helpers.js";

function piPaths(homeDir: string) {
  const piDir = path.join(homeDir, ".pi");
  const agentDir = path.join(piDir, "agent");
  const localBin = path.join(homeDir, ".local", "bin");
  return {
    piDir,
    agentDir,
    localBin,
    skillFile: path.join(agentDir, "skills", "agent-fast", "SKILL.md"),
    extensionFile: path.join(agentDir, "extensions", "agent-fast-snapshot.ts"),
    cliShimPosix: path.join(localBin, "agent-fast"),
    cliShimWin: path.join(localBin, "agent-fast.cmd"),
    cliShim: path.join(localBin, process.platform === "win32" ? "agent-fast.cmd" : "agent-fast"),
  };
}

function isDirOnPath(dir: string, env: NodeJS.ProcessEnv): boolean {
  const rawPath = env.PATH ?? env.Path ?? "";
  const norm = (s: string) => {
    const resolved = path.resolve(s).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const target = norm(dir);
  return rawPath
    .split(path.delimiter)
    .filter(Boolean)
    .some((entry) => norm(entry) === target);
}

export function buildPosixShimContent(agentFastCliEntry: string): string {
  return `#!/bin/sh\nexec node "${agentFastCliEntry}" "$@"\n`;
}

export function buildWindowsShimContent(agentFastCliEntry: string): string {
  return `@echo off\r\nnode "${agentFastCliEntry}" %*\r\n`;
}

export function buildPiSnapshotExtension(hookBridgePath: string): string {
  const escapedPath = hookBridgePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    "// Managed by agent-fast — zero-MCP SessionStart workspace snapshot extension for pi / oh-my-pi",
    'import { execFileSync } from "node:child_process";',
    "",
    `const HOOK_BRIDGE = "${escapedPath}";`,
    "",
    "interface PiExtensionEvent {",
    "  systemPrompt?: string;",
    "}",
    "",
    "interface PiExtensionContext {",
    "  cwd?: string;",
    "}",
    "",
    "interface PiExtensionApi {",
    "  on(",
    '    event: "session_start" | "before_agent_start",',
    "    handler: (event: PiExtensionEvent, ctx?: PiExtensionContext) => unknown,",
    "  ): void;",
    "}",
    "",
    "export default function agentFastSnapshotExtension(pi: PiExtensionApi): void {",
    "  let cachedSnapshot = \"\";",
    "  let cachedCwd = \"\";",
    "",
    "  const loadSnapshot = (cwd: string): string => {",
    "    if (cachedSnapshot && cachedCwd === cwd) return cachedSnapshot;",
    "    try {",
    '      const raw = execFileSync(process.execPath, [HOOK_BRIDGE, "session-start", "--host", "pi", "--cwd", cwd], {',
    '        encoding: "utf8",',
    "        timeout: 3000,",
    '        stdio: ["ignore", "pipe", "ignore"],',
    "      });",
    "      const parsed = JSON.parse(raw) as { snapshot?: string };",
    '      cachedSnapshot = typeof parsed.snapshot === "string" ? parsed.snapshot : "";',
    "      cachedCwd = cwd;",
    "    } catch {",
    '      cachedSnapshot = "";',
    "    }",
    "    return cachedSnapshot;",
    "  };",
    "",
    '  pi.on("session_start", (_event, ctx) => {',
    '    cachedSnapshot = "";',
    '    cachedCwd = "";',
    "    const cwd = ctx?.cwd || process.cwd();",
    "    loadSnapshot(cwd);",
    "  });",
    "",
    '  pi.on("before_agent_start", (event, ctx) => {',
    "    const cwd = ctx?.cwd || process.cwd();",
    "    const snap = loadSnapshot(cwd);",
    "    if (!snap || typeof event?.systemPrompt !== \"string\") return;",
    "    if (event.systemPrompt.includes(\"[agent-fast startup snapshot]\")) return;",
    "    return {",
    "      systemPrompt: `${event.systemPrompt}\\n\\n${snap}`,",
    "    };",
    "  });",
    "}",
    "",
  ].join("\n");
}

async function validatePiFiles(p: ReturnType<typeof piPaths>, install: boolean, extension: boolean) {
  const targets = [p.skillFile];
  if (extension) targets.push(p.extensionFile);
  if (install) {
    targets.push(p.cliShimPosix);
    if (process.platform === "win32") targets.push(p.cliShimWin);
  }
  for (const file of targets) {
    const text = await readTextFileSafe(file);
    if (text === null) continue;
    const skill = buildRoutingRulesMarkdown("pi", [], "agent-fast") + "\n";
    if (file === p.skillFile && (text === skill || text === skill.replace(investigationRoute + "\n", ""))) continue;
    if (file === p.extensionFile && text.startsWith("// Managed by agent-fast —")) continue;
    if (file === p.cliShimPosix && /^#!\/bin\/sh\nexec node "[^"\n]+[\\/]agent-fast\.mjs" "\$@"\n$/.test(text)) continue;
    if (file === p.cliShimWin && /^@echo off\r\nnode "[^"\n]+[\\/]agent-fast\.mjs" %\*\r\n$/.test(text)) continue;
    throw new Error(`${file}: unmanaged or modified pi file; refusing to overwrite or remove`);
  }
}

export const piAdapter: HostAdapter = {
  id: "pi",
  displayName: "pi / oh-my-pi (Zero-Bloat CLI + Skill)",
  deliveryMode: "cli-skill",
  defaultTools: resolveToolsForHost("pi", "default"),
  budget: getBudgetPolicy("pi"),

  async detect(ctx: AdapterContext): Promise<HostDetection> {
    const p = piPaths(ctx.homeDir);
    const piBin = (await findExecutable("pi", ctx.env)) ?? (await findExecutable("omp", ctx.env));
    const hasDir = await pathExists(p.piDir);
    const installed = Boolean(piBin || hasDir);

    const hasSkill = await pathExists(p.skillFile);
    const hasExt = await pathExists(p.extensionFile);
    const hasShim = await pathExists(p.cliShim);
    const onPath = Boolean(await findExecutable("agent-fast", ctx.env)) || isDirOnPath(p.localBin, ctx.env);

    const details: string[] = [];
    const warnings: string[] = [];
    if (piBin) details.push(`pi/omp binary: ${piBin}`);
    if (hasShim) details.push(`CLI shim: ${p.cliShim}`);
    if (hasSkill) details.push(`On-demand Skill: ${p.skillFile}`);
    if (hasExt) details.push(`SessionStart Extension: ${p.extensionFile}`);
    if (hasShim && !onPath) {
      warnings.push(
        `Shim directory ${p.localBin} is not in PATH. Add it to PATH (or run 'npm install -g' for agent-fast) so pi can invoke 'agent-fast' directly.`,
      );
    }

    return {
      installed,
      configured: hasSkill && hasShim,
      binaryPath: piBin,
      configPaths: [p.cliShim, p.skillFile, p.extensionFile],
      details,
      warnings,
    };
  },

  async plan(ctx: AdapterContext, opts: InstallOptions): Promise<InstallPlan> {
    const p = piPaths(ctx.homeDir);
    const tools = resolveToolsForHost("pi", opts.profile);
    const actions = [
      `Install zero-overhead CLI shim at ${p.cliShim}`,
      `Install <1 KB on-demand Skill at ${p.skillFile} (zero permanent MCP schema bloat)`,
    ];
    if (opts.installPiExtension) {
      actions.push(`Install lightweight SessionStart TS Extension at ${p.extensionFile}`);
    }
    return {
      host: "pi",
      deliveryMode: "cli-skill",
      tools,
      actions,
      warnings: [],
    };
  },

  async install(ctx: AdapterContext, opts: InstallOptions): Promise<InstallOutcome> {
    const p = piPaths(ctx.homeDir);
    const plan = await this.plan(ctx, opts);
    if (opts.dryRun) {
      return {
        host: "pi",
        status: "dry-run",
        deliveryMode: "cli-skill",
        tools: plan.tools,
        changes: plan.actions,
        warnings: plan.warnings,
      };
    }

    const changes: string[] = [];
    const cliEntry = path.join(ctx.distDir, "agent-fast.mjs");
    const hookBridgePath = path.join(ctx.distDir, "hook-bridge.mjs");

    await validatePiFiles(p, true, Boolean(opts.installPiExtension));
    // 1. CLI shim (emit both .cmd and POSIX shim on Windows for PowerShell/cmd + Git Bash)
    if (process.platform === "win32") {
      await writeTextFileAtomic(p.cliShimWin, buildWindowsShimContent(cliEntry));
      await writeTextFileAtomic(p.cliShimPosix, buildPosixShimContent(cliEntry));
      changes.push(`Installed CLI shims at ${p.cliShimWin} and ${p.cliShimPosix}`);
    } else {
      await writeTextFileAtomic(p.cliShimPosix, buildPosixShimContent(cliEntry));
      await fs.chmod(p.cliShimPosix, 0o755);
      changes.push(`Installed CLI shim at ${p.cliShimPosix}`);
    }

    const warnings: string[] = [];
    if (!isDirOnPath(p.localBin, ctx.env) && !(await findExecutable("agent-fast", ctx.env))) {
      warnings.push(
        `Add ${p.localBin} to your PATH so pi can call 'agent-fast' directly.`,
      );
    }

    // 2. On-demand Skill
    const skillBody = buildRoutingRulesMarkdown("pi", plan.tools, "agent-fast");
    await writeTextFileAtomic(p.skillFile, `${skillBody}\n`);
    changes.push(`Installed on-demand Skill at ${p.skillFile}`);

    // 3. Optional lightweight TS Extension
    if (opts.installPiExtension) {
      await writeTextFileAtomic(p.extensionFile, buildPiSnapshotExtension(hookBridgePath));
      changes.push(`Installed SessionStart TS Extension at ${p.extensionFile}`);
    }

    return {
      host: "pi",
      status: "installed",
      deliveryMode: "cli-skill",
      tools: plan.tools,
      changes,
      warnings,
    };
  },

  async uninstall(ctx: AdapterContext, opts: { dryRun: boolean }): Promise<UninstallOutcome> {
    const p = piPaths(ctx.homeDir);
    const changes: string[] = [];
    await validatePiFiles(p, false, true);
    const targets = [p.skillFile, p.extensionFile];
    for (const target of targets) {
      if (await pathExists(target)) {
        changes.push(`Remove ${target}`);
        if (!opts.dryRun) {
          await fs.rm(target, { force: true });
        }
      }
    }
    if (changes.length === 0) {
      return { host: "pi", status: "not-installed", changes: [], warnings: [] };
    }
    return {
      host: "pi",
      status: opts.dryRun ? "dry-run" : "uninstalled",
      changes,
      warnings: [],
    };
  },

  async doctor(ctx: AdapterContext): Promise<DoctorResult> {
    const det = await this.detect(ctx);
    return {
      host: "pi",
      displayName: this.displayName,
      detected: det.installed,
      configured: det.configured,
      healthy: det.configured || !det.installed,
      deliveryMode: this.deliveryMode,
      summary: det.configured
        ? "Configured (zero-bloat CLI shim + on-demand Skill)"
        : det.installed
          ? "Detected (not yet configured)"
          : "Not detected",
      details: det.details,
      warnings: det.warnings,
    };
  },
};
