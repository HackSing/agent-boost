import { spawnSync } from "node:child_process";
import pkg from "../../package.json" with { type: "json" };
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgyFastCli, resolveCliToolAlias } from "../engine/cli-runner.js";
import { generateWorkspaceSnapshot } from "../core/snapshot-service.js";
import {
  analyzeDshUsage,
  formatDshUsageReport,
} from "../core/dsh-usage.js";
import { runWindowsStats } from "../core/win-stats.js";
import { runHookSessionStart } from "../transports/hook-bridge.js";
import { runMcpEntry } from "../transports/mcp-entry.js";
import {
  ALL_ADAPTERS,
  INSTALLABLE_ADAPTERS,
  getAdapter,
  isInstallableHostId,
} from "../adapters/registry.js";
import { buildRoutingRulesMarkdown } from "../adapters/fs-helpers.js";
import { resolveToolsForHost } from "../core/budget.js";
import type {
  AdapterContext,
  DshTransport,
  HostId,
  InstallOptions,
  InstallableHostId,
  ToolProfile,
} from "../types/adapter.js";

function resolvePackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/agent-fast.mjs -> root is .. ; src/cli/index.ts -> root is ../..
  if (path.basename(here) === "dist") return path.resolve(here, "..");
  return path.resolve(here, "..", "..");
}

export function createAdapterContext(
  overrides: Partial<AdapterContext> = {},
): AdapterContext {
  const packageRoot = overrides.packageRoot ?? resolvePackageRoot();
  const env = overrides.env ?? process.env;
  const homeDir =
    overrides.homeDir ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir());
  return {
    homeDir,
    env,
    packageRoot,
    distDir: overrides.distDir ?? path.join(packageRoot, "dist"),
    version: overrides.version ?? pkg.version,
  };
}

function formatMainHelp(version: string): string {
  return [
    `agent-fast v${version} — Multi-agent latency, token & worktree accelerator`,
    "",
    "Usage:",
    "  agent-fast <command> [options]",
    "",
    "Workbench & Multi-Host Commands:",
    "  install    Detect & configure agents (Antigravity, Claude Code, Codex, DSH, pi)",
    "             Options: --targets auto|all|antigravity,claude,codex,dsh,pi",
    "                      --profile default|full|readonly|minimal",
    "                      --dsh-transport native|mcp  --dsh-intercept-pwsh true|false",
    "                      --replace-agy-fast  --no-pi-extension  --dry-run  --json",
    "  uninstall  Remove agent-fast integrations cleanly without touching other configs",
    "             Options: --targets all|antigravity,claude,codex,dsh,pi  --dsh-transport native|mcp  --dry-run  --json",
    "  stats      Local anonymous counters and Orca Chat (today | weekly | doctor | --help)",
    "  doctor     Inspect Orca + all hosted agents, conflicts, and runtime health",
    "             Options: --json  --orca  --dsh-usage [--sessions N]",
    "  brief      Print compact routing rules / CLI brief (--host pi|claude|codex|dsh|antigravity)",
    "",
    "Runtime Transports:",
    "  mcp        Start stdio MCP server (--host <id> --profile <p> --tools <list>)",
    "  hook       Run protocol-translated hook (hook session-start --host antigravity|claude|codex|pi|raw)",
    "  snapshot   Generate worktree-cached workspace snapshot (--cwd <dir> --host <id> --json)",
    "",
    "Direct Zero-MCP CLI Tools (for pi, subagents, Swarm workers & scripts):",
    "  search     Batch text/regex/symbol/related/glob/fuzzy/read-only git queries",
    "  outline    Multi-language symbol outlines or signatures-only --skeleton",
    "  slice      Read targeted line ranges or symbol bodies (path::Class.method)",
    "  edit       Atomic multi-file edits with optional inline --verify",
    "  check      Concurrent non-interactive commands with compact output & --fail-fast",
    "",
  ].join("\n");
}

function parseTargetsList(
  raw: string,
): "auto" | "all" | InstallableHostId[] {
  const v = raw.trim().toLowerCase();
  if (v === "auto" || v === "all") return v;
  const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("--targets must be 'auto', 'all', or comma-separated host IDs.");
  }
  const out: InstallableHostId[] = [];
  for (const part of parts) {
    if (!isInstallableHostId(part)) {
      throw new Error(
        `Invalid target "${part}". Valid targets: antigravity, claude, codex, dsh, pi.`,
      );
    }
    if (!out.includes(part)) out.push(part);
  }
  return out;
}

function parseProfile(raw: string): ToolProfile {
  const v = raw.trim().toLowerCase();
  if (v === "default" || v === "full" || v === "readonly" || v === "minimal") {
    return v;
  }
  throw new Error(`Invalid --profile "${raw}". Expected: default | full | readonly | minimal.`);
}

function parseDshTransport(raw: string): DshTransport {
  const v = raw.trim().toLowerCase();
  if (v === "native" || v === "mcp") return v;
  throw new Error(`Invalid --dsh-transport "${raw}". Expected: native | mcp.`);
}

function parseBooleanFlag(raw: string, flag: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "on" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "off" || v === "no") return false;
  throw new Error(`Invalid ${flag} "${raw}". Expected: true | false.`);
}

function resolveDshSessionsDir(ctx: AdapterContext): string {
  const home = ctx.env.DSH_HOME?.trim() || "~/.dsh";
  const dir = /^~(?:[\\/]|$)/.test(home) ? path.join(ctx.homeDir, home.slice(2)) : home;
  return path.resolve(dir, "sessions");
}

async function handleInstall(
  argv: readonly string[],
  ctx: AdapterContext,
): Promise<number> {
  let targetsSpec: "auto" | "all" | InstallableHostId[] = "auto";
  let dryRun = false;
  let asJson = false;
  let profile: ToolProfile = "default";
  let replaceAgyFast = false;
  let installPiExtension = true;
  let dshTransport: DshTransport = "native";
  let dshInterceptPwsh: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--replace-agy-fast") {
      replaceAgyFast = true;
    } else if (arg === "--no-pi-extension") {
      installPiExtension = false;
    } else if (arg === "--targets" && argv[i + 1]) {
      targetsSpec = parseTargetsList(argv[++i]);
    } else if (arg.startsWith("--targets=")) {
      targetsSpec = parseTargetsList(arg.slice("--targets=".length));
    } else if (arg === "--profile" && argv[i + 1]) {
      profile = parseProfile(argv[++i]);
    } else if (arg.startsWith("--profile=")) {
      profile = parseProfile(arg.slice("--profile=".length));
    } else if (arg === "--dsh-transport" && argv[i + 1]) {
      dshTransport = parseDshTransport(argv[++i]);
    } else if (arg.startsWith("--dsh-transport=")) {
      dshTransport = parseDshTransport(arg.slice("--dsh-transport=".length));
    } else if (arg === "--dsh-intercept-pwsh" && argv[i + 1]) {
      dshInterceptPwsh = parseBooleanFlag(argv[++i], "--dsh-intercept-pwsh");
    } else if (arg.startsWith("--dsh-intercept-pwsh=")) {
      dshInterceptPwsh = parseBooleanFlag(
        arg.slice("--dsh-intercept-pwsh=".length),
        "--dsh-intercept-pwsh",
      );
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(formatMainHelp(ctx.version));
      return 0;
    } else {
      throw new Error(`Unknown install option: ${arg}`);
    }
  }

  let selectedAdapters = [...INSTALLABLE_ADAPTERS];
  if (targetsSpec === "auto") {
    const detected = await Promise.all(
      INSTALLABLE_ADAPTERS.map(async (adapter) => ({
        adapter,
        det: await adapter.detect(ctx),
      })),
    );
    selectedAdapters = detected.filter((x) => x.det.installed).map((x) => x.adapter);
  } else if (Array.isArray(targetsSpec)) {
    selectedAdapters = targetsSpec.map((id) => getAdapter(id));
  }

  const opts: InstallOptions = {
    dryRun,
    profile,
    replaceAgyFast,
    installPiExtension,
    dshTransport,
    dshInterceptPwsh,
  };

  const outcomes = [];
  for (const adapter of selectedAdapters) {
    outcomes.push(await adapter.install(ctx, opts));
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ version: ctx.version, dryRun, outcomes }, null, 2)}\n`);
    return 0;
  }

  if (outcomes.length === 0) {
    process.stdout.write(
      "No supported agents detected. Pass --targets antigravity,claude,codex,dsh,pi to install explicitly.\n",
    );
    return 0;
  }

  process.stdout.write(
    `agent-fast v${ctx.version} ${dryRun ? "(dry-run plan)" : "install results"}:\n`,
  );
  for (const out of outcomes) {
    process.stdout.write(
      `\n[${out.host}] status=${out.status} mode=${out.deliveryMode} tools=${out.tools.join(",") || "none"}\n`,
    );
    for (const c of out.changes) {
      process.stdout.write(`  - ${c}\n`);
    }
    for (const w of out.warnings) {
      process.stdout.write(`  ! WARNING: ${w}\n`);
    }
  }
  return 0;
}

async function handleUninstall(
  argv: readonly string[],
  ctx: AdapterContext,
): Promise<number> {
  let targetsSpec: "all" | InstallableHostId[] = "all";
  let dryRun = false;
  let asJson = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--targets" && argv[i + 1]) {
      const parsed = parseTargetsList(argv[++i]);
      targetsSpec = parsed === "auto" ? "all" : parsed;
    } else if (arg.startsWith("--targets=")) {
      const parsed = parseTargetsList(arg.slice("--targets=".length));
      targetsSpec = parsed === "auto" ? "all" : parsed;
    } else if (arg === "--dsh-transport" && argv[i + 1]) {
      parseDshTransport(argv[++i]);
    } else if (arg.startsWith("--dsh-transport=")) {
      parseDshTransport(arg.slice("--dsh-transport=".length));
    } else {
      throw new Error(`Unknown uninstall option: ${arg}`);
    }
  }

  const adapters =
    targetsSpec === "all"
      ? [...INSTALLABLE_ADAPTERS]
      : targetsSpec.map((id) => getAdapter(id));

  const outcomes = [];
  for (const adapter of adapters) {
    outcomes.push(await adapter.uninstall(ctx, { dryRun }));
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ version: ctx.version, dryRun, outcomes }, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(
    `agent-fast v${ctx.version} ${dryRun ? "(dry-run uninstall)" : "uninstall results"}:\n`,
  );
  for (const out of outcomes) {
    process.stdout.write(`\n[${out.host}] status=${out.status}\n`);
    for (const c of out.changes) {
      process.stdout.write(`  - ${c}\n`);
    }
  }
  return 0;
}

async function handleDoctor(
  argv: readonly string[],
  ctx: AdapterContext,
): Promise<number> {
  let asJson = false;
  let dshUsage = false;
  let sessionsLimit = 10;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") asJson = true;
    else if (arg === "--orca") continue;
    else if (arg === "--dsh-usage") dshUsage = true;
    else if (arg === "--sessions" && argv[i + 1]) {
      const raw = argv[++i]!;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new Error(`Invalid --sessions "${raw}". Expected an integer from 1 to 100.`);
      }
      sessionsLimit = parsed;
    } else if (arg.startsWith("--sessions=")) {
      const raw = arg.slice("--sessions=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new Error(`Invalid --sessions "${raw}". Expected an integer from 1 to 100.`);
      }
      sessionsLimit = parsed;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: agent-fast doctor [--json] [--orca] [--dsh-usage [--sessions N]]\n",
      );
      return 0;
    } else {
      throw new Error(`Unknown doctor option: ${arg}`);
    }
  }

  if (dshUsage) {
    const report = await analyzeDshUsage({
      sessionsDir: resolveDshSessionsDir(ctx),
      limit: sessionsLimit,
    });
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ version: ctx.version, node: process.version, ...report }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(formatDshUsageReport(report));
    }
    return 0;
  }
  if (sessionsLimit !== 10 || argv.includes("--sessions") || argv.some((a) => a.startsWith("--sessions="))) {
    throw new Error("--sessions requires --dsh-usage");
  }

  const results = await Promise.all(ALL_ADAPTERS.map((a) => a.doctor(ctx)));
  const snapSample = await generateWorkspaceSnapshot({
    workspaceDir: process.cwd(),
    host: "generic",
    useCache: false,
    env: ctx.env,
  });

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          version: ctx.version,
          node: process.version,
          distDir: ctx.distDir,
          snapshotCheck: {
            ok: snapSample.ok,
            bytes: snapSample.bytes,
            elapsedMs: snapSample.elapsedMs,
            isLinkedWorktree: snapSample.worktree.isLinkedWorktree,
          },
          hosts: results,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  process.stdout.write(`agent-fast v${ctx.version} doctor (Node ${process.version})\n`);
  process.stdout.write(
    `Snapshot engine: ${snapSample.ok ? `OK (${snapSample.elapsedMs}ms, ${snapSample.bytes} bytes)` : "idle (non-workspace cwd)"}\n\n`,
  );
  for (const r of results) {
    const icon = r.configured ? (r.healthy ? "OK" : "WARN") : r.detected ? "READY" : "--";
    process.stdout.write(`[${icon}] ${r.displayName} (${r.deliveryMode})\n`);
    process.stdout.write(`     ${r.summary}\n`);
    for (const d of r.details) {
      process.stdout.write(`     - ${d}\n`);
    }
    for (const w of r.warnings) {
      process.stdout.write(`     ! ${w}\n`);
    }
  }
  return 0;
}

async function handleSnapshot(
  argv: readonly string[],
  ctx: AdapterContext,
): Promise<number> {
  let cwd = process.cwd();
  let host: HostId | "generic" = "generic";
  let asJson = false;
  let noCache = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && argv[i + 1]) cwd = argv[++i];
    else if (arg.startsWith("--cwd=")) cwd = arg.slice("--cwd=".length);
    else if (arg === "--host" && argv[i + 1]) host = argv[++i] as HostId | "generic";
    else if (arg.startsWith("--host=")) host = arg.slice("--host=".length) as HostId | "generic";
    else if (arg === "--json") asJson = true;
    else if (arg === "--no-cache") noCache = true;
    else throw new Error(`Unknown snapshot option: ${arg}`);
  }

  const res = await generateWorkspaceSnapshot({
    workspaceDir: cwd,
    host,
    useCache: !noCache,
    env: ctx.env,
  });

  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    process.stderr.write(`Unable to generate snapshot for: ${res.workspaceDir}\n`);
    return 1;
  }
  process.stdout.write(`${res.markdown}\n`);
  return 0;
}

function handleBrief(argv: readonly string[]): number {
  let host: HostId | "generic" = "pi";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) host = argv[++i] as HostId | "generic";
    else if (arg.startsWith("--host=")) host = arg.slice("--host=".length) as HostId | "generic";
  }
  const tools = resolveToolsForHost(host, "default");
  process.stdout.write(`${buildRoutingRulesMarkdown(host, tools)}\n`);
  return 0;
}

export async function runMainCli(
  argv: readonly string[],
  ctx: AdapterContext = createAdapterContext(),
): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === "stats") {
    if (process.platform === "win32") {
      return runWindowsStats(rest);
    }
    const script = fileURLToPath(new URL("./fast_stats.py", import.meta.url));
    const result = spawnSync("/usr/bin/python3", ["-IBS", script, ...rest], {stdio:"inherit"});
    if (result.error) process.stderr.write("stats requires /usr/bin/python3 and the bundled reader.\n");
    return result.status ?? 1;
  }
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(formatMainHelp(ctx.version));
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`${ctx.version}\n`);
    return 0;
  }
  if (cmd === "install") return handleInstall(rest, ctx);
  if (cmd === "uninstall") return handleUninstall(rest, ctx);
  if (cmd === "doctor" || cmd === "status") return handleDoctor(rest, ctx);
  if (cmd === "mcp") return runMcpEntry(rest, ctx.env);
  if (cmd === "hook") {
    const sub = rest[0] === "session-start" ? rest.slice(1) : rest;
    return runHookSessionStart(sub, { env: ctx.env });
  }
  if (cmd === "snapshot") return handleSnapshot(rest, ctx);
  if (cmd === "brief") return handleBrief(rest);

  if (resolveCliToolAlias(cmd)) {
    return runAgyFastCli([cmd, ...rest]);
  }

  process.stderr.write(
    `Unknown command "${cmd}". Run "agent-fast --help" for usage.\n`,
  );
  return 1;
}

const isDirectEntry =
  process.argv[1] &&
  (process.argv[1].endsWith("agent-fast.mjs") ||
    process.argv[1].endsWith("agent-fast") ||
    process.argv[1].endsWith("index.ts"));

if (isDirectEntry) {
  runMainCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
