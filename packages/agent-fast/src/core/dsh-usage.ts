/**
 * DSH session-log usage analyzer for `agent-fast doctor --dsh-usage`.
 *
 * Reads recent `$DSH_HOME/sessions/<cwd>/<session>/session.v4.jsonl.zstd`
 * logs, decompresses every independent zstd frame (Node's single-frame
 * decompressor does not walk concatenated frames), tolerates corrupted
 * frames, and derives snapshot/tool/pwsh/fast-path/elapsed/usage metrics from
 * existing session events only (no new event types).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { classifyPwshCommand } from "../dsh-plugin/pwsh-classifier.js";

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;
const { zstdDecompressSync } = zlib;
const ZSTD_UNAVAILABLE = "zstd decompression is unavailable in this Node runtime (use Node 22.15+ LTS or 24+)";
const SESSION_LOG_FILENAME = "session.v4.jsonl.zstd";

export const DSH_NATIVE_AGENT_FAST_TOOLS = [
  "batch_search",
  "quick_outline",
  "read_slices",
  "run_checks",
  "apply_edits",
] as const;
const NATIVE_TOOL_SET = new Set<string>(DSH_NATIVE_AGENT_FAST_TOOLS);

export type DshPwshCategory = "asar" | "node-script" | "readonly-explore" | "other";
const PWSH_CATEGORIES: readonly DshPwshCategory[] = [
  "asar",
  "node-script",
  "readonly-explore",
  "other",
];

export interface DecodedZstdFrames {
  text: string;
  frames: number;
  corruptedFrames: number;
  errors: string[];
  unsupported?: boolean;
}

export interface DshPwshCommandReport {
  index: number;
  command: string;
  category: DshPwshCategory;
  classifier: "fastpath" | "passthrough";
  planKind?: string;
  reason?: string;
}

export interface DshUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  events: number;
}

export interface DshToolCallGroups {
  agentFastNative: number;
  agentFastMcp: number;
  pwsh: number;
  other: number;
}

export interface DshSessionUsageReport {
  ok: boolean;
  error?: string;
  sessionId: string | null;
  file: string;
  cwd: string | null;
  title: string | null;
  createdAt: number | null;
  elapsedMs: number | null;
  jobElapsedMs: number | null;
  model: string | null;
  toolCatalogSize: number | null;
  agentFastTools: { native: string[]; mcp: string[] };
  snapshotInjected: boolean;
  snapshotCount: number;
  toolCalls: Record<string, number>;
  toolCallGroups: DshToolCallGroups;
  toolErrors: number;
  pwshCategories: Record<string, number>;
  pwshClassifier: { fastpath: number; passthrough: number };
  pwshCommands: DshPwshCommandReport[];
  usage: DshUsageTotals | null;
  events: number;
  frames: number;
  corruptedFrames: number;
  lineParseErrors: number;
  decompressErrors: string[];
}

export interface DshUsageReport {
  sessionsDir: string;
  exists: boolean;
  sessions: DshSessionUsageReport[];
  totals: {
    sessions: number;
    okSessions: number;
    withSnapshot: number;
    toolCalls: Record<string, number>;
    toolCallGroups: DshToolCallGroups;
    toolErrors: number;
    pwshCategories: Record<string, number>;
    pwshClassifier: { fastpath: number; passthrough: number };
    elapsedMs: number;
    jobElapsedMs: number;
    usage: DshUsageTotals | null;
  };
  warnings: string[];
}

function emptyGroupCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of PWSH_CATEGORIES) out[key] = 0;
  return out;
}

function emptyGroups(): DshToolCallGroups {
  return { agentFastNative: 0, agentFastMcp: 0, pwsh: 0, other: 0 };
}

function emptyUsageTotals(): DshUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    events: 0,
  };
}

function isZstdMagicAt(buf: Buffer, offset: number): "frame" | "skippable" | null {
  if (offset < 0 || offset + 4 > buf.length) return null;
  const value = buf.readUInt32LE(offset);
  if (value === ZSTD_MAGIC) return "frame";
  if ((value & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) return "skippable";
  return null;
}

function findNextZstdMagic(buf: Buffer, from: number): number {
  for (let i = Math.max(0, from); i + 4 <= buf.length; i++) {
    if (isZstdMagicAt(buf, i)) return i;
  }
  return -1;
}

/**
 * Walk one zstd frame's headers/blocks and return the byte offset just past
 * its checksum. Throws on malformed or truncated frames.
 */
function parseZstdFrameEnd(buf: Buffer, offset: number): number {
  const kind = isZstdMagicAt(buf, offset);
  if (kind === null) throw new Error("missing zstd magic");
  if (kind === "skippable") {
    if (offset + 8 > buf.length) throw new Error("truncated skippable frame header");
    const size = buf.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end > buf.length) throw new Error("truncated skippable frame payload");
    return end;
  }
  let p = offset + 4;
  if (p >= buf.length) throw new Error("truncated frame header descriptor");
  const descriptor = buf[p]!;
  p += 1;
  const fcsFlag = descriptor >> 6;
  const singleSegment = ((descriptor >> 5) & 1) === 1;
  if ((descriptor & 0x08) !== 0) throw new Error("reserved frame header bit set");
  const hasChecksum = ((descriptor >> 2) & 1) === 1;
  const dictFlag = descriptor & 0x03;
  if (!singleSegment) {
    if (p >= buf.length) throw new Error("truncated window descriptor");
    p += 1;
  }
  const dictSize = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  p += dictSize;
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  p += fcsSize;
  if (p > buf.length) throw new Error("truncated frame header");

  for (let guard = 0; guard < 1_000_000; guard++) {
    if (p + 3 > buf.length) throw new Error("truncated block header");
    const header = buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16);
    p += 3;
    const last = (header & 1) === 1;
    const blockType = (header >> 1) & 3;
    const blockSize = header >>> 3;
    if (blockType === 3) throw new Error("reserved block type");
    if (blockType === 1) {
      p += 1;
    } else {
      p += blockSize;
    }
    if (p > buf.length) throw new Error("truncated block payload");
    if (last) break;
  }
  if (hasChecksum) p += 4;
  if (p > buf.length) throw new Error("truncated frame checksum");
  return p;
}

/**
 * Decompress a multi-frame zstd session log. Corrupted/malformed frames are
 * skipped and counted; later valid frames are still recovered.
 */
export function decodeDshSessionFrames(input: Buffer | Uint8Array): DecodedZstdFrames {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (typeof zstdDecompressSync !== "function") {
    return {
      text: "",
      frames: 0,
      corruptedFrames: 0,
      errors: [ZSTD_UNAVAILABLE],
      unsupported: true,
    };
  }
  const chunks: Buffer[] = [];
  const errors: string[] = [];
  let frames = 0;
  let corruptedFrames = 0;
  let offset = 0;

  while (offset < buf.length) {
    const kind = isZstdMagicAt(buf, offset);
    if (kind === null) {
      const next = findNextZstdMagic(buf, offset + 1);
      corruptedFrames += 1;
      errors.push(`skipped malformed bytes at offset ${offset}`);
      if (next === -1) break;
      offset = next;
      continue;
    }
    let frameEnd: number;
    try {
      frameEnd = parseZstdFrameEnd(buf, offset);
    } catch (err) {
      corruptedFrames += 1;
      errors.push(
        `frame at offset ${offset}: ${err instanceof Error ? err.message : String(err)}`,
      );
      const next = findNextZstdMagic(buf, offset + 1);
      if (next === -1) break;
      offset = next;
      continue;
    }
    if (kind === "skippable") {
      offset = frameEnd;
      continue;
    }
    try {
      const out = zstdDecompressSync(buf.subarray(offset, frameEnd));
      chunks.push(Buffer.from(out));
      frames += 1;
      offset = frameEnd;
    } catch (err) {
      corruptedFrames += 1;
      errors.push(
        `frame at offset ${offset}: ${err instanceof Error ? err.message : String(err)}`,
      );
      const next = findNextZstdMagic(buf, offset + 4);
      if (next === -1) break;
      offset = next;
    }
  }

  return {
    text: Buffer.concat(chunks).toString("utf8"),
    frames,
    corruptedFrames,
    errors,
  };
}

const ASAR_RE = /(?:\.asar\b|\basar\b|asar\.(?:cjs|js|mjs)\b)/i;
const NODE_SCRIPT_RE =
  /(?:^|[\s;&|(])(?:node|nodejs|npm|npx|pnpm|yarn)(?:\.exe)?\b|@['"]\s*\r?\n|require\s*\(\s*['"]node:|from\s+['"]node:/i;
const READONLY_START_RE =
  /^\s*(?:Get-ChildItem|gci|ls|dir|Get-Content|gc|cat|type|Select-String|sls|rg|grep|git\s+(?:status|log|grep|diff|show|branch|rev-parse|ls-files|ls-tree|blame|shortlog|describe|tag|remote|rev-list|cat-file))\b/i;
const SIDE_EFFECT_RE =
  /\b(?:Remove-Item|Set-Content|Add-Content|Out-File|New-Item|Move-Item|Copy-Item|Start-Process|Stop-Process|Clear-Item|Rename-Item|Set-Item|Invoke-[A-Za-z]+|Out-Download)\b/i;

export function categorizePwshCommand(
  command: string,
  classification: ReturnType<typeof classifyPwshCommand>,
): DshPwshCategory {
  if (ASAR_RE.test(command)) return "asar";
  if (NODE_SCRIPT_RE.test(command)) return "node-script";
  if (classification.kind === "fastpath") return "readonly-explore";
  if (READONLY_START_RE.test(command) && !SIDE_EFFECT_RE.test(command)) {
    return "readonly-explore";
  }
  return "other";
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function emptySessionReport(file: string, error: string): DshSessionUsageReport {
  return {
    ok: false,
    error,
    sessionId: null,
    file,
    cwd: null,
    title: null,
    createdAt: null,
    elapsedMs: null,
    jobElapsedMs: null,
    model: null,
    toolCatalogSize: null,
    agentFastTools: { native: [], mcp: [] },
    snapshotInjected: false,
    snapshotCount: 0,
    toolCalls: {},
    toolCallGroups: emptyGroups(),
    toolErrors: 0,
    pwshCategories: emptyGroupCounts(),
    pwshClassifier: { fastpath: 0, passthrough: 0 },
    pwshCommands: [],
    usage: null,
    events: 0,
    frames: 0,
    corruptedFrames: 0,
    lineParseErrors: 0,
    decompressErrors: [error],
  };
}

export function analyzeDshSessionLog(
  buffer: Buffer | Uint8Array,
  fileLabel: string,
  sessionDirName?: string,
): DshSessionUsageReport {
  const decoded = decodeDshSessionFrames(buffer);
  if (decoded.unsupported) {
    return emptySessionReport(fileLabel, decoded.errors[0] ?? "zstd unsupported");
  }
  const events: Array<Record<string, unknown>> = [];
  let lineParseErrors = 0;
  for (const line of decoded.text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) events.push(parsed);
      else lineParseErrors += 1;
    } catch {
      lineParseErrors += 1;
    }
  }
  if (events.length === 0) {
    const reason =
      decoded.errors[0] ??
      (decoded.frames === 0
        ? "no readable zstd frames"
        : lineParseErrors > 0
          ? "session log contained no valid JSON events"
          : "session log is empty");
    const empty = emptySessionReport(fileLabel, reason);
    empty.frames = decoded.frames;
    empty.corruptedFrames = decoded.corruptedFrames;
    empty.lineParseErrors = lineParseErrors;
    empty.decompressErrors = decoded.errors;
    return empty;
  }

  let sessionId: string | null = sessionDirName
    ? sessionDirName.replace(/^session-/, "")
    : null;
  let cwd: string | null = null;
  let title: string | null = null;
  let createdAt: number | null = null;
  let model: string | null = null;
  let toolCatalogSize: number | null = null;
  const nativeCatalog: string[] = [];
  const mcpCatalog: string[] = [];
  let snapshotCount = 0;
  let toolErrors = 0;
  let lastEventTime: number | undefined;
  let jobElapsedMs = 0;
  let jobCount = 0;
  const toolCalls: Record<string, number> = {};
  const toolCallGroups = emptyGroups();
  const pwshCategories = emptyGroupCounts();
  const pwshClassifier = { fastpath: 0, passthrough: 0 };
  const pwshCommands: DshPwshCommandReport[] = [];
  const usageTotals = emptyUsageTotals();
  let usageEvents = 0;

  for (const event of events) {
    const type = event.type;
    const data = isRecord(event.data) ? event.data : undefined;
    const time = finiteNumber(event.time);
    if (time !== undefined && (lastEventTime === undefined || time > lastEventTime)) {
      lastEventTime = time;
    }

    if (type === "session") {
      if (typeof event.id === "string" && event.id) sessionId = event.id;
      if (typeof event.cwd === "string" && event.cwd) cwd = event.cwd;
      const created = finiteNumber(event.createdAt);
      if (created !== undefined) createdAt = created;
      continue;
    }
    if (type === "session/title" && data && typeof data.title === "string") {
      title = data.title;
      continue;
    }
    if (type === "request/header" && data) {
      const header = isRecord(data.header) ? data.header : undefined;
      if (header && toolCatalogSize === null && Array.isArray(header.tools)) {
        toolCatalogSize = header.tools.length;
        for (const tool of header.tools) {
          const name = isRecord(tool) && typeof tool.name === "string" ? tool.name : undefined;
          if (!name) continue;
          if (NATIVE_TOOL_SET.has(name)) nativeCatalog.push(name);
          else if (name.startsWith("mcp__agent-fast__")) mcpCatalog.push(name);
        }
      }
      const config = header && isRecord(header.config) ? header.config : undefined;
      if (!model && config && typeof config.model === "string") model = config.model;
      continue;
    }
    if (type === "request/context" && data && typeof data.model === "string" && !model) {
      model = data.model;
      continue;
    }
    if (type === "user/message" && data) {
      const source = isRecord(data.source) ? data.source : undefined;
      if (source && source.kind === "agent-fast-snapshot") snapshotCount += 1;
      continue;
    }
    if (type === "assistant/message" && data) {
      const usage = isRecord(data.usage) ? data.usage : undefined;
      if (usage) {
        usageEvents += 1;
        usageTotals.inputTokens += finiteNumber(usage.inputTokens) ?? 0;
        usageTotals.outputTokens += finiteNumber(usage.outputTokens) ?? 0;
        usageTotals.cacheReadTokens += finiteNumber(usage.cacheReadTokens) ?? 0;
        usageTotals.cacheWriteTokens += finiteNumber(usage.cacheWriteTokens) ?? 0;
        usageTotals.totalTokens += finiteNumber(usage.totalTokens) ?? 0;
      }
      continue;
    }
    if (type === "tool/result" && data) {
      const message = isRecord(data.message) ? data.message : undefined;
      if (message && message.isError === true) toolErrors += 1;
      continue;
    }
    if (type === "job/settled" && data) {
      const startedAt = finiteNumber(data.startedAt);
      const finishedAt = finiteNumber(data.finishedAt);
      if (startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt) {
        jobElapsedMs += finishedAt - startedAt;
        jobCount += 1;
      }
      continue;
    }
    if (type === "tool/call" && data && typeof data.name === "string") {
      const name = data.name;
      toolCalls[name] = (toolCalls[name] ?? 0) + 1;
      if (NATIVE_TOOL_SET.has(name)) toolCallGroups.agentFastNative += 1;
      else if (name.startsWith("mcp__agent-fast__")) toolCallGroups.agentFastMcp += 1;
      else if (name === "pwsh") toolCallGroups.pwsh += 1;
      else toolCallGroups.other += 1;

      if (name === "pwsh") {
        const parsedArgs = parseMaybeJson(data.arguments);
        let command = "";
        if (isRecord(parsedArgs) && typeof parsedArgs.command === "string") {
          command = parsedArgs.command;
        } else if (typeof data.arguments === "string") {
          command = data.arguments;
        }
        const classification = classifyPwshCommand(command);
        const category = categorizePwshCommand(command, classification);
        pwshCategories[category] = (pwshCategories[category] ?? 0) + 1;
        if (classification.kind === "fastpath") {
          pwshClassifier.fastpath += 1;
          pwshCommands.push({
            index: pwshCommands.length,
            command,
            category,
            classifier: "fastpath",
            planKind: classification.plan.kind,
          });
        } else {
          pwshClassifier.passthrough += 1;
          pwshCommands.push({
            index: pwshCommands.length,
            command,
            category,
            classifier: "passthrough",
            reason: classification.reason,
          });
        }
      }
    }
  }

  const startedAt = createdAt ?? finiteNumber(events[0]?.time);
  const elapsedMs =
    startedAt !== undefined && lastEventTime !== undefined && lastEventTime >= startedAt
      ? lastEventTime - startedAt
      : null;
  const usage = usageEvents > 0 ? { ...usageTotals, events: usageEvents } : null;

  return {
    ok: true,
    sessionId,
    file: fileLabel,
    cwd,
    title,
    createdAt: createdAt ?? null,
    elapsedMs,
    jobElapsedMs: jobCount > 0 ? jobElapsedMs : null,
    model,
    toolCatalogSize,
    agentFastTools: { native: nativeCatalog, mcp: mcpCatalog },
    snapshotInjected: snapshotCount > 0,
    snapshotCount,
    toolCalls,
    toolCallGroups,
    toolErrors,
    pwshCategories,
    pwshClassifier,
    pwshCommands,
    usage,
    events: events.length,
    frames: decoded.frames,
    corruptedFrames: decoded.corruptedFrames,
    lineParseErrors,
    decompressErrors: decoded.errors,
  };
}

export interface AnalyzeDshUsageOptions {
  sessionsDir: string;
  limit?: number;
}

async function findSessionLogFiles(dir: string, maxDepth = 4): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name === SESSION_LOG_FILENAME) {
        found.push(full);
      }
    }
  }
  await walk(dir, 0);
  return found;
}

function mergeUsage(
  target: DshUsageTotals,
  source: DshUsageTotals,
): void {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.totalTokens += source.totalTokens;
  target.events += source.events;
}

export async function analyzeDshUsage(
  options: AnalyzeDshUsageOptions,
): Promise<DshUsageReport> {
  const sessionsDir = path.resolve(options.sessionsDir);
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.min(100, Math.trunc(options.limit))
      : 10;
  const report: DshUsageReport = {
    sessionsDir,
    exists: false,
    sessions: [],
    totals: {
      sessions: 0,
      okSessions: 0,
      withSnapshot: 0,
      toolCalls: {},
      toolCallGroups: emptyGroups(),
      toolErrors: 0,
      pwshCategories: emptyGroupCounts(),
      pwshClassifier: { fastpath: 0, passthrough: 0 },
      elapsedMs: 0,
      jobElapsedMs: 0,
      usage: null,
    },
    warnings: [],
  };

  if (typeof zstdDecompressSync !== "function") report.warnings.push(ZSTD_UNAVAILABLE);
  let dirStat;
  try {
    dirStat = await fs.stat(sessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      report.warnings.push(`DSH sessions directory not found: ${sessionsDir}`);
    } else {
      report.warnings.push(
        `DSH sessions directory unreadable: ${sessionsDir} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    return report;
  }
  if (!dirStat.isDirectory()) {
    report.warnings.push(`DSH sessions path is not a directory: ${sessionsDir}`);
    return report;
  }
  report.exists = true;
  if (typeof zstdDecompressSync !== "function") return report;

  const allFiles = await findSessionLogFiles(sessionsDir);
  if (allFiles.length === 0) {
    report.warnings.push(`No ${SESSION_LOG_FILENAME} logs found under ${sessionsDir}`);
    return report;
  }
  const withTimes = await Promise.all(
    allFiles.map(async (file) => {
      const stat = await fs.stat(file).catch(() => undefined);
      return { file, mtimeMs: stat?.mtimeMs ?? 0 };
    }),
  );
  withTimes.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );
  const selected = withTimes.slice(0, limit);
  const totals = report.totals;
  const totalUsage = emptyUsageTotals();
  let anyUsage = false;

  for (const entry of selected) {
    const relFile = path.relative(sessionsDir, entry.file) || path.basename(entry.file);
    const sessionDirName = path.basename(path.dirname(entry.file));
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(entry.file);
    } catch (err) {
      const failed = emptySessionReport(
        relFile,
        `cannot read session log: ${err instanceof Error ? err.message : String(err)}`,
      );
      report.sessions.push(failed);
      report.warnings.push(`${relFile}: ${failed.error}`);
      totals.sessions += 1;
      continue;
    }
    const session = analyzeDshSessionLog(buffer, relFile, sessionDirName);
    report.sessions.push(session);
    totals.sessions += 1;
    if (!session.ok) continue;
    totals.okSessions += 1;
    if (session.snapshotInjected) totals.withSnapshot += 1;
    for (const [name, count] of Object.entries(session.toolCalls)) {
      totals.toolCalls[name] = (totals.toolCalls[name] ?? 0) + count;
    }
    totals.toolCallGroups.agentFastNative += session.toolCallGroups.agentFastNative;
    totals.toolCallGroups.agentFastMcp += session.toolCallGroups.agentFastMcp;
    totals.toolCallGroups.pwsh += session.toolCallGroups.pwsh;
    totals.toolCallGroups.other += session.toolCallGroups.other;
    totals.toolErrors += session.toolErrors;
    for (const key of PWSH_CATEGORIES) {
      totals.pwshCategories[key] =
        (totals.pwshCategories[key] ?? 0) + (session.pwshCategories[key] ?? 0);
    }
    totals.pwshClassifier.fastpath += session.pwshClassifier.fastpath;
    totals.pwshClassifier.passthrough += session.pwshClassifier.passthrough;
    totals.elapsedMs += session.elapsedMs ?? 0;
    totals.jobElapsedMs += session.jobElapsedMs ?? 0;
    if (session.usage) {
      anyUsage = true;
      mergeUsage(totalUsage, session.usage);
    }
  }
  totals.usage = anyUsage ? totalUsage : null;
  return report;
}

function formatMs(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatUsage(usage: DshUsageTotals | null): string {
  if (!usage) return "(no usage events)";
  return `input=${usage.inputTokens} output=${usage.outputTokens} cacheRead=${usage.cacheReadTokens} cacheWrite=${usage.cacheWriteTokens} total=${usage.totalTokens} (${usage.events} responses)`;
}

function formatToolCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  if (entries.length === 0) return "(none)";
  return entries.map(([name, count]) => `${name}=${count}`).join(", ");
}

function previewCommand(command: string, maxChars = 160): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars)}...`;
}

export function formatDshUsageReport(report: DshUsageReport): string {
  const lines: string[] = [];
  lines.push(
    `DSH usage (sessions dir: ${report.sessionsDir}, analyzed ${report.sessions.length})`,
  );
  if (!report.exists) {
    for (const warning of report.warnings) lines.push(`! ${warning}`);
    return `${lines.join("\n")}\n`;
  }
  for (const warning of report.warnings) lines.push(`! ${warning}`);
  if (report.sessions.length === 0) return `${lines.join("\n")}\n`;

  for (const session of report.sessions) {
    lines.push("");
    const label = session.sessionId ?? "(unknown session)";
    if (!session.ok) {
      lines.push(`Session ${label}  [unreadable] ${session.file}`);
      lines.push(`  error: ${session.error ?? "unknown error"}`);
      continue;
    }
    lines.push(
      `Session ${label}  ${session.file}  created=${session.createdAt !== null ? new Date(session.createdAt).toISOString() : "n/a"}  elapsed=${formatMs(session.elapsedMs)}  jobTime=${formatMs(session.jobElapsedMs)}`,
    );
    if (session.title) lines.push(`  title: ${session.title}`);
    lines.push(`  cwd: ${session.cwd ?? "n/a"}`);
    lines.push(
      `  model: ${session.model ?? "n/a"}  tool catalog: ${session.toolCatalogSize ?? "n/a"}  agent-fast native: ${session.agentFastTools.native.join(",") || "(none)"}  mcp: ${session.agentFastTools.mcp.join(",") || "(none)"}`,
    );
    lines.push(
      `  snapshot: ${session.snapshotInjected ? "yes" : "no"} (count=${session.snapshotCount})  usage: ${formatUsage(session.usage)}`,
    );
    lines.push(
      `  tool calls (${Object.values(session.toolCalls).reduce((a, b) => a + b, 0)}): ${formatToolCounts(session.toolCalls)} | groups: agent-fast-native=${session.toolCallGroups.agentFastNative}, agent-fast-mcp=${session.toolCallGroups.agentFastMcp}, pwsh=${session.toolCallGroups.pwsh}, other=${session.toolCallGroups.other}, errors=${session.toolErrors}`,
    );
    lines.push(
      `  pwsh categories (${session.pwshCommands.length}): ${PWSH_CATEGORIES.map((k) => `${k}=${session.pwshCategories[k] ?? 0}`).join(", ")}  classifier: fastpath=${session.pwshClassifier.fastpath}, passthrough=${session.pwshClassifier.passthrough}`,
    );
    for (const command of session.pwshCommands) {
      const match =
        command.classifier === "fastpath"
          ? `fastpath:${command.planKind ?? "?"}`
          : `passthrough: ${command.reason ?? "unknown"}`;
      lines.push(`    [${command.category}] (${match}) ${previewCommand(command.command)}`);
    }
    if (session.corruptedFrames > 0) {
      lines.push(`  corrupted frames skipped: ${session.corruptedFrames}`);
    }
    if (session.lineParseErrors > 0) {
      lines.push(`  unparsable JSONL lines skipped: ${session.lineParseErrors}`);
    }
  }

  const totals = report.totals;
  lines.push("");
  lines.push(
    `Totals: sessions=${totals.sessions} readable=${totals.okSessions} snapshot=${totals.withSnapshot}/${totals.okSessions} elapsed=${formatMs(totals.elapsedMs)} jobTime=${formatMs(totals.jobElapsedMs)}`,
  );
  lines.push(`  tool calls: ${formatToolCounts(totals.toolCalls)}`);
  lines.push(
    `  groups: agent-fast-native=${totals.toolCallGroups.agentFastNative}, agent-fast-mcp=${totals.toolCallGroups.agentFastMcp}, pwsh=${totals.toolCallGroups.pwsh}, other=${totals.toolCallGroups.other}, errors=${totals.toolErrors}`,
  );
  lines.push(
    `  pwsh categories: ${PWSH_CATEGORIES.map((k) => `${k}=${totals.pwshCategories[k] ?? 0}`).join(", ")}  classifier: fastpath=${totals.pwshClassifier.fastpath}, passthrough=${totals.pwshClassifier.passthrough}`,
  );
  lines.push(`  usage: ${formatUsage(totals.usage)}`);
  return `${lines.join("\n")}\n`;
}
