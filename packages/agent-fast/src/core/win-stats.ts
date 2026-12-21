import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALLOWED_HOSTS = new Set(["codex", "antigravity", "claude", "dsh", "dsh_mcp", "pi"]);
const ALLOWED_KINDS = new Set([
  "context",
  "snapshot",
  "run_checks",
  "page",
  "batch_search",
  "quick_outline",
  "apply_edits",
  "read_slices",
]);
const MAX_SHARD_BYTES = 9 * 1024 * 1024;
const SUM_FIELDS = [
  "planned",
  "executed",
  "failed",
  "passed",
  "cancelled",
  "skipped",
  "cacheLookup",
  "cacheHit",
  "outputBytes",
  "error",
  "rejected",
  "timeout",
  "exitNonzero",
  "incomplete",
  "unknown",
  "returned",
  "priorDrops",
] as const;

export interface WinStatsSummary {
  platform: "win32";
  configPath: string;
  statsDir: string;
  enabled: boolean;
  days: number;
  fromMs: number;
  toMs: number;
  shards: Array<{ file: string; bytes: number }>;
  events: number;
  invalidLines: number;
  byHost: Record<string, Record<string, number>>;
  byKind: Record<string, Record<string, number>>;
  latencyMs: { n: number; median: number | null; p95: number | null };
  totals: Record<string, number>;
  text_delta_bytes: null;
  rpc_delta_bytes: null;
  context: null;
  limits: string[];
}

function isUnc(p: string): boolean {
  return /^[/\\]{2}/.test(p);
}

export function winStatsBaseDir(): string {
  const local =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.resolve(local, "agent-fast");
}

function safeFile(filePath: string, limit: number): fs.Stats | undefined {
  if (!filePath || isUnc(filePath) || !path.isAbsolute(filePath)) return undefined;
  const s = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!s || !s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > limit)
    return undefined;
  if (fs.realpathSync.native(filePath).toLowerCase() !== path.resolve(filePath).toLowerCase())
    return undefined;
  return s;
}

function ensureSafeDir(dirPath: string): void {
  if (isUnc(dirPath) || !path.isAbsolute(dirPath)) throw new Error("Unsafe stats directory.");
  const s = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (s && (!s.isDirectory() || s.isSymbolicLink())) throw new Error("Unsafe stats directory.");
  if (!s) fs.mkdirSync(dirPath, { recursive: true });
  if (fs.realpathSync.native(dirPath).toLowerCase() !== path.resolve(dirPath).toLowerCase())
    throw new Error("Unsafe stats directory.");
}

function readConfig(cfgPath: string): { exists: boolean; valid: boolean; enabled: boolean; hosts?: string[] } {
  const s = safeFile(cfgPath, 16384);
  if (!s) {
    const exists = Boolean(fs.lstatSync(cfgPath, { throwIfNoEntry: false }));
    return { exists, valid: !exists, enabled: false };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const valid = Boolean(raw && typeof raw === "object" && raw.version === 1 && typeof raw.enabled === "boolean");
    return {
      exists: true,
      valid,
      enabled: valid && raw.enabled === true,
      hosts: Array.isArray(raw?.hosts) ? raw.hosts.filter((h: unknown) => typeof h === "string") : undefined,
    };
  } catch {
    return { exists: true, valid: false, enabled: false };
  }
}

function writeConfig(cfgPath: string, enabled: boolean): void {
  const dir = path.dirname(cfgPath);
  ensureSafeDir(dir);
  const existing = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
    throw new Error("Unsafe stats config file.");
  }
  const tmp = cfgPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, enabled }, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, cfgPath);
}

function pct(values: number[]): { n: number; median: number | null; p95: number | null } {
  const n = values.length;
  if (!n) return { n: 0, median: null, p95: null };
  values.sort((a, b) => a - b);
  return {
    n,
    median: Math.round(((values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2) * 100) / 100,
    p95: Math.round(values[Math.ceil(0.95 * n) - 1]! * 100) / 100,
  };
}

function addBucket(target: Record<string, number>, row: Record<string, unknown>): void {
  target.events = (target.events ?? 0) + 1;
  for (const field of SUM_FIELDS) {
    const val = row[field];
    if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
      target[field] = (target[field] ?? 0) + val;
    }
  }
}

export function readWindowsStats(days = 1, baseDir = winStatsBaseDir()): WinStatsSummary {
  const safeDays = Math.min(365, Math.max(1, Math.trunc(days)));
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - safeDays + 1);
  const fromMs = start.getTime();
  const toMs = now.getTime();

  const configPath = path.join(baseDir, "stats-config.json");
  const statsDir = path.join(baseDir, "stats-v1");
  const cfg = readConfig(configPath);
  const shards: Array<{ file: string; bytes: number }> = [];
  const byHost: Record<string, Record<string, number>> = {};
  const byKind: Record<string, Record<string, number>> = {};
  const totals: Record<string, number> = {};
  const latenciesMs: number[] = [];
  let events = 0;
  let invalidLines = 0;

  const dirStat = fs.lstatSync(statsDir, { throwIfNoEntry: false });
  if (dirStat && dirStat.isDirectory() && !dirStat.isSymbolicLink() &&
      fs.realpathSync.native(statsDir).toLowerCase() === path.resolve(statsDir).toLowerCase()) {
    for (const file of fs.readdirSync(statsDir).sort()) {
      if (!/^\d{4}-(0[1-9]|1[012])\.jsonl$/.test(file)) continue;
      const full = path.join(statsDir, file);
      const st = safeFile(full, MAX_SHARD_BYTES);
      if (!st) continue;
      shards.push({ file, bytes: st.size });
      const text = fs.readFileSync(full, "utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line);
        } catch {
          invalidLines++;
          continue;
        }
        if (
          !row ||
          row.v !== 1 ||
          row.platform !== "win32" ||
          typeof row.host !== "string" ||
          !ALLOWED_HOSTS.has(row.host) ||
          typeof row.kind !== "string" ||
          !ALLOWED_KINDS.has(row.kind) ||
          typeof row.minute !== "number" ||
          !Number.isSafeInteger(row.minute)
        ) {
          invalidLines++;
          continue;
        }
        const tsMs = row.minute * 60000;
        if (tsMs < fromMs || tsMs > toMs + 60000) continue;
        events++;
        if (typeof row.us === "number" && Number.isFinite(row.us) && row.us >= 0) {
          latenciesMs.push(row.us / 1000);
        }
        addBucket(totals, row);
        addBucket((byHost[row.host] ??= {}), row);
        addBucket((byKind[row.kind] ??= {}), row);
      }
    }
  }

  return {
    platform: "win32",
    configPath,
    statsDir,
    enabled: cfg.enabled,
    days: safeDays,
    fromMs,
    toMs,
    shards,
    events,
    invalidLines,
    byHost,
    byKind,
    latencyMs: pct(latenciesMs),
    totals,
    text_delta_bytes: null,
    rpc_delta_bytes: null,
    context: null,
    limits: [
      "Windows 仅记录 Fast 统一埋点层的匿名数字（耗时/次数/缓存命中/返回字节/错误），不记录命令、路径、代码或参数。",
      "Windows 尚未启用日常上下文注入与日志折叠回取，text_delta_bytes / rpc_delta_bytes / context 明确为空。",
      "默认关闭；运行 agent-fast stats enable 开启，pause 暂停并保留数据，clear 暂停并清空月度分片。",
    ],
  };
}

const WIN_HELP = [
  "agent-fast stats (Windows local anonymous ledger)",
  "  today | daily | weekly [--days N] [--json]",
  "  doctor | status [--json]",
  "  enable | pause | clear",
  "Default: OFF. Reuses measure.ts counters without paths, commands or args.",
  "Note: Windows does not enable daily context/logs replay, so replay byte deltas stay null.",
].join("\n") + "\n";

export function runWindowsStats(argv: readonly string[]): number {
  let command = "today";
  let days: number | undefined;
  let asJson = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help" || arg === "help") {
      process.stdout.write(WIN_HELP);
      return 0;
    }
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--days") {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next < 1 || next > 365) {
        process.stderr.write("Invalid --days (expected integer 1..365).\n");
        return 2;
      }
      days = next;
    } else if (arg.startsWith("--days=")) {
      const next = Number(arg.slice("--days=".length));
      if (!Number.isInteger(next) || next < 1 || next > 365) {
        process.stderr.write("Invalid --days (expected integer 1..365).\n");
        return 2;
      }
      days = next;
    } else if (["today", "daily", "weekly", "doctor", "status", "enable", "pause", "clear"].includes(arg)) {
      command = arg;
    } else {
      process.stderr.write(`Unknown stats option: ${arg}\n${WIN_HELP}`);
      return 2;
    }
  }

  const baseDir = winStatsBaseDir();
  const configPath = path.join(baseDir, "stats-config.json");
  const statsDir = path.join(baseDir, "stats-v1");
  try {
    if (command === "enable") {
      writeConfig(configPath, true);
      ensureSafeDir(statsDir);
      process.stdout.write(`Windows Fast stats enabled: ${configPath}\n`);
      return 0;
    }
    if (command === "pause") {
      writeConfig(configPath, false);
      process.stdout.write(`Windows Fast stats paused (existing data preserved): ${configPath}\n`);
      return 0;
    }
    if (command === "clear") {
      writeConfig(configPath, false);
      if (fs.lstatSync(statsDir, { throwIfNoEntry: false })?.isDirectory()) {
        for (const file of fs.readdirSync(statsDir)) {
          if (/^\d{4}-(0[1-9]|1[012])\.jsonl$/.test(file)) {
            const full = path.join(statsDir, file);
            if (safeFile(full, 64 * 1024 * 1024)) fs.unlinkSync(full);
          }
        }
      }
      process.stdout.write(`Windows Fast stats paused and cleared: ${statsDir}\n`);
      return 0;
    }
    const effectiveDays = days ?? (command === "weekly" ? 7 : 1);
    const summary = readWindowsStats(effectiveDays, baseDir);
    if (asJson) {
      process.stdout.write(JSON.stringify(summary) + "\n");
      return 0;
    }
    const lines = [
      `Agent Fast stats (win32) · 采集状态: ${summary.enabled ? "开启" : "关闭（默认）"} · 最近 ${summary.days} 天`,
      `配置: ${summary.configPath}`,
      `分片: ${summary.shards.length} 个 (${summary.shards.reduce((a, b) => a + b.bytes, 0)} B) · 事件: ${summary.events} 条 · 坏行: ${summary.invalidLines}`,
    ];
    if (summary.events > 0) {
      lines.push(
        `耗时中位/P95: ${summary.latencyMs.median ?? "—"} / ${summary.latencyMs.p95 ?? "—"} ms (n=${summary.latencyMs.n})`,
        `缓存查询/命中: ${summary.totals.cacheLookup ?? 0} / ${summary.totals.cacheHit ?? 0} · 输出字节: ${summary.totals.outputBytes ?? 0} B · 失败/报错: ${summary.totals.failed ?? 0}/${summary.totals.error ?? 0}`,
      );
      lines.push("按宿主:");
      for (const [host, b] of Object.entries(summary.byHost)) {
        lines.push(`  - ${host}: ${b.events ?? 0} 次 · 输出 ${b.outputBytes ?? 0} B · 错误 ${b.error ?? 0}`);
      }
      lines.push("按工具:");
      for (const [kind, b] of Object.entries(summary.byKind)) {
        lines.push(`  - ${kind}: ${b.events ?? 0} 次 · 缓存命中 ${b.cacheHit ?? 0}/${b.cacheLookup ?? 0} · 错误 ${b.error ?? 0}`);
      }
    }
    lines.push("差值说明: text_delta_bytes / rpc_delta_bytes / context = 平台未启用该特性");
    for (const limit of summary.limits) lines.push(" - " + limit);
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  } catch (err) {
    process.stderr.write(`Windows stats failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
