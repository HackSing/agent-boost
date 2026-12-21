import { attempt } from "../core/measure.js";
/**
 * agent-fast native DSH (DeepSeek Harness) Cordis plugin.
 *
 * Registers the agent-fast tools directly in the DSH host process and injects
 * the workspace snapshot once per session through the `agent/pre-step`
 * waterfall. The bundle is self-contained ESM (node builtins only) and is
 * copied to `$DSH_HOME/agent-fast/dsh-plugin.mjs` by the DSH adapter.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveToolsForHost } from "../core/budget.js";
import { nativeSession } from "../core/native.js";
import { replayPage } from "../core/replay.js";
import { evidence } from "../core/evidence.js";
import { generateWorkspaceSnapshot } from "../core/snapshot-service.js";
import { isHomeOrSystemRoot } from "../engine/utils/snapshot.js";
import { isExplicitAbsoluteOrHomePath } from "../engine/utils/mcp-cwd.js";
import { MCP_CALL_BUDGET_SEC } from "../engine/utils/exec-utils.js";
import { runBatchSearch, type BatchSearchInput } from "../engine/tools/batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "../engine/tools/read-slices.js";
import { runChecks, type RunChecksInput } from "../engine/tools/run-checks.js";
import { runApplyEdits, type ApplyEditsInput } from "../engine/tools/apply-edits.js";
import { createPwshFastPathInterceptor } from "./pwsh-fastpath.js";
import type { ToolName, ToolProfile } from "../types/adapter.js";

export { classifyPwshCommand } from "./pwsh-classifier.js";
export {
  buildPwshForegroundValue,
  createPwshFastPathInterceptor,
  isPathInside,
} from "./pwsh-fastpath.js";
export type {
  PwshFastPathInterceptor,
  PwshFastPathStats,
  PwshForegroundValue,
} from "./pwsh-fastpath.js";
export type {
  PwshCommandClassification,
  PwshFastPathPlan,
  PwshGitPlan,
  PwshListPlan,
  PwshReadPlan,
} from "./pwsh-classifier.js";

export const name = "agent-fast-dsh";
export const inject = ["tools"];

export const DSH_SNAPSHOT_SOURCE_KIND = "agent-fast-snapshot";

const PROFILES: readonly ToolProfile[] = ["default", "full", "readonly", "minimal"];
const PLUGIN_TEXT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { text: { type: "string" } },
  required: ["text"],
};

export interface ResolvedDshPluginConfig {
  profile: ToolProfile;
  tools: ToolName[];
  snapshot: boolean;
  interceptPwsh: boolean;
  warnings: string[];
}

export interface DshToolResult {
  text: string;
  isError: boolean;
}

export interface DshToolContentBlock {
  type: "text";
  text: string;
}

export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => DshToolContentBlock[];
  };
  execute: (args: unknown, exec: DshRunContext) => Promise<unknown>;
}

export interface DshSessionEvent {
  type?: unknown;
  data?: unknown;
  [key: string]: unknown;
}

export interface DshSession {
  id?: string;
  header?: { cwd?: string };
  readEvents?: () => Promise<readonly DshSessionEvent[]>;
  surface?: { nodes?: readonly number[] };
  eventAt?: (seq: number) => DshSessionEvent | undefined;
  events?: readonly DshSessionEvent[];
}

export interface DshAgent {
  session?: DshSession;
}

export interface DshRunContext {
  agent?: DshAgent;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface DshLogger {
  warn?: (message: string) => void;
  info?: (message: string) => void;
  debug?: (message: string) => void;
}

export interface DshContext {
  tools: { register: (tool: DshToolDefinition) => () => void };
  logger?: DshLogger | ((name?: string) => DshLogger);
  effect?: <T>(fn: () => T) => unknown;
  on?: (event: string, listener: (...args: any[]) => any) => () => void;
  [key: string]: unknown;
}

export function resolveDshPluginConfig(rawConfig: unknown): ResolvedDshPluginConfig {
  const raw =
    rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
      ? (rawConfig as Record<string, unknown>)
      : {};
  const warnings: string[] = [];
  const rawProfile = typeof raw.profile === "string" ? raw.profile.trim().toLowerCase() : "default";
  let profile: ToolProfile = "default";
  if (PROFILES.includes(rawProfile as ToolProfile)) {
    profile = rawProfile as ToolProfile;
  } else if (rawProfile) {
    warnings.push(`Unknown DSH plugin profile "${rawProfile}"; falling back to "default".`);
  }
  if (raw.snapshot !== undefined && typeof raw.snapshot !== "boolean") {
    warnings.push("DSH plugin config 'snapshot' must be a boolean; using true.");
  }
  if (raw.interceptPwsh !== undefined && typeof raw.interceptPwsh !== "boolean") {
    warnings.push("DSH plugin config 'interceptPwsh' must be a boolean; using true.");
  }
  return {
    profile,
    tools: resolveToolsForHost("dsh", profile),
    snapshot: raw.snapshot !== false,
    interceptPwsh: raw.interceptPwsh !== false,
    warnings,
  };
}

export function resolvePluginCwd(
  explicitCwd: unknown,
  sessionCwd: unknown,
):
  | { ok: true; cwd: string }
  | { ok: false; error: string } {
  if (explicitCwd !== undefined && explicitCwd !== null && typeof explicitCwd !== "string") {
    return {
      ok: false,
      error: `Error: 'cwd' must be a string path (received ${Array.isArray(explicitCwd) ? "array" : typeof explicitCwd}).`,
    };
  }
  const raw = typeof explicitCwd === "string" ? explicitCwd.trim() : "";
  const base =
    typeof sessionCwd === "string" && sessionCwd.trim() ? sessionCwd.trim() : undefined;
  if (raw) {
    if (isExplicitAbsoluteOrHomePath(raw)) return { ok: true, cwd: raw };
    if (base) return { ok: true, cwd: path.resolve(base, raw) };
    return {
      ok: false,
      error: `Error: 'cwd' must be an absolute workspace path because this DSH session has no workspace directory. Received relative cwd: ${JSON.stringify(raw)}.`,
    };
  }
  if (base) return { ok: true, cwd: base };
  return {
    ok: false,
    error: "Error: 'cwd' is required because this DSH session did not report a workspace directory. Pass the active workspace root explicitly in 'cwd'.",
  };
}

export function hasSnapshotMessage(events: readonly unknown[]): boolean {
  if (!Array.isArray(events)) return false;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const record = event as { type?: unknown; data?: unknown };
    if (record.type !== "user/message" || !record.data || typeof record.data !== "object") {
      continue;
    }
    const source = (record.data as { source?: unknown }).source;
    if (
      source &&
      typeof source === "object" &&
      (source as { kind?: unknown }).kind === DSH_SNAPSHOT_SOURCE_KIND
    ) {
      return true;
    }
  }
  return false;
}

export function buildSnapshotUserMessage(
  markdown: string,
  id: string = randomUUID(),
): {
  id: string;
  role: "user";
  content: Array<{ type: "text"; text: string }>;
  source: { kind: typeof DSH_SNAPSHOT_SOURCE_KIND };
} {
  return {
    id,
    role: "user",
    content: [{ type: "text", text: markdown }],
    source: { kind: DSH_SNAPSHOT_SOURCE_KIND },
  };
}

/**
 * Skip snapshots for the home directory, filesystem roots, and empty
 * directories. Any error is treated as ineligible (fail-open).
 */
export async function isSnapshotWorkspaceEligible(
  workspaceDir: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) return false;
  const resolved = path.resolve(workspaceDir);
  try {
    if (await isHomeOrSystemRoot(resolved, undefined, env)) return false;
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) return false;
    const entries = await fs.readdir(resolved);
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function sessionHasSnapshot(agent: DshAgent | undefined): Promise<boolean> {
  const session = agent?.session;
  if (!session) return false;
  if (typeof session.readEvents === "function") {
    return hasSnapshotMessage(await session.readEvents());
  }
  if (Array.isArray(session.events)) return hasSnapshotMessage(session.events);
  if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === "function") {
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq);
      if (event?.type === "user/message" && hasSnapshotMessage([event])) return true;
    }
  }
  return false;
}

async function buildSnapshotMessage(
  workspaceDir: string | undefined,
): Promise<ReturnType<typeof buildSnapshotUserMessage> | undefined> {
  if (!workspaceDir) return undefined;
  if (!(await isSnapshotWorkspaceEligible(workspaceDir))) return undefined;
  const snapshot = await generateWorkspaceSnapshot({
    workspaceDir,
    host: "dsh",
    useCache: true,
  });
  if (!snapshot.ok || !snapshot.markdown.trim()) return undefined;
  return buildSnapshotUserMessage(snapshot.markdown);
}

function dshToolCwdDescription(): string {
  return "Absolute workspace directory. Omit to default to the active DSH session cwd; pass it when the session has no workspace.";
}

function textOutputSchema(): Record<string, unknown> {
  return { ...PLUGIN_TEXT_OUTPUT_SCHEMA };
}

function renderTextOutput(_args: unknown, value: unknown): DshToolContentBlock[] {
  const text =
    value && typeof value === "object" &&
    typeof (value as { text?: unknown }).text === "string"
      ? (value as { text: string }).text
      : String(value ?? "");
  return [{ type: "text", text }];
}

function errorMessage(text: string): string {
  return text.replace(/^Error:\s*/, "").trim() || "agent-fast tool failed";
}

function defineTool(
  toolName: ToolName,
  description: string,
  parameters: Record<string, unknown>,
  run: (args: Record<string, unknown>, sessionRoot?: string) => Promise<DshToolResult>,
): DshToolDefinition {
  return {
    name: toolName,
    description,
    parameters,
    output: { schema: textOutputSchema(), render: renderTextOutput },
    async execute(args, exec) {
      const record =
        args && typeof args === "object" && !Array.isArray(args)
          ? ({ ...(args as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      const resolved = resolvePluginCwd(
        record.cwd,
        exec?.agent?.session?.header?.cwd,
      );
      if (!resolved.ok) throw new Error(errorMessage(resolved.error));
      const session = exec?.agent?.session;
      const invoke = () => attempt(session?.header?.cwd===resolved.cwd?"dsh":"off",resolved.cwd,toolName,record,()=>run({ ...record, cwd: resolved.cwd }, session?.header?.cwd));
      const result = toolName === "run_checks" && session?.id
        ? await nativeSession.run(session.id, invoke) : await invoke();
      if (result.isError) throw new Error(errorMessage(result.text));
      return { text: result.text };
    },
  };
}

function batchSearchParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      cwd: { type: "string", description: dshToolCwdDescription() },
      queries: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
            },
            pattern: { type: "string" },
            path: { type: "string" },
            glob: { type: "string" },
            multiline: { type: "boolean" },
            outputMode: {
              type: "string",
              enum: ["content", "files_with_matches", "count"],
            },
            fileType: { type: "string" },
            sortBy: { type: "string", enum: ["path", "mtime"] },
            caseSensitive: { type: "boolean" },
            contextLines: { type: "integer", minimum: 0, maximum: 20 },
            maxResults: { type: "integer", minimum: 1, maximum: 200 },
            enclosing: { type: "boolean" },
          },
          required: ["type", "pattern"],
        },
      },
      maxChars: { type: "integer", minimum: 500, maximum: 8800 },
    },
    required: ["queries"],
  };
}

function readSlicesParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      cwd: { type: "string", description: dshToolCwdDescription() },
      outlines: {
        type: "array",
        maxItems: 40,
        items: { type: "string" },
      },
      symbols: {
        type: "array",
        maxItems: 30,
        items: { type: "string" },
      },
      slices: {
        type: "array",
        maxItems: 30,
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            ranges: {
              type: "array",
              minItems: 1,
              items: {
                type: "array",
                minItems: 2,
                maxItems: 2,
                items: { type: "integer", minimum: 1 },
              },
            },
          },
          required: ["path", "ranges"],
        },
      },
      lineRanges: {
        type: "array",
        maxItems: 30,
        items: { type: "string" },
      },
      maxChars: { type: "integer", minimum: 1000, maximum: 8800 },
    },
  };
}

function quickOutlineParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      cwd: { type: "string", description: dshToolCwdDescription() },
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 40,
        items: { type: "string" },
      },
      mode: { type: "string", enum: ["outline", "skeleton"] },
      maxChars: { type: "integer", minimum: 1000, maximum: 8800 },
    },
    required: ["paths"],
  };
}

export function runChecksParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      cwd: { type: "string", description: dshToolCwdDescription() },
      replay: { type: "string", description: "Use only with commands: [] to fetch a page; no command runs." },
      offset: { type: "integer", minimum: 0 },
      commands: {
        type: "array",
        minItems: 0,
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            command: { type: "string" },
            cwd: { type: "string" },
            timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
          },
          required: ["command"],
        },
      },
      concurrency: { type: "integer", minimum: 1, maximum: 8 },
      timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
      outputMode: { type: "string", enum: ["compact", "full"] },
      failFast: { type: "boolean" },
      maxChars: { type: "integer", minimum: 500, maximum: 8800 },
    },
    required: ["commands"],
  };
}

function applyEditsParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      cwd: { type: "string", description: dshToolCwdDescription() },
      edits: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            hunks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  target: { type: "string" },
                  replacement: { type: "string" },
                  startLine: { type: "integer", minimum: 1 },
                  endLine: { type: "integer", minimum: 1 },
                  replaceAll: { type: "boolean" },
                },
                required: ["target", "replacement"],
              },
            },
            create: { type: "string" },
            overwrite: { type: "boolean" },
          },
          required: ["path"],
        },
      },
      dryRun: { type: "boolean" },
      bestEffort: { type: "boolean" },
      diff: { type: "boolean" },
      verify: { type: "string" },
      verifyTimeoutSec: {
        type: "integer",
        minimum: 1,
        maximum: MCP_CALL_BUDGET_SEC,
      },
      maxVerifyChars: {
        type: "integer",
        minimum: 300,
        maximum: 7500,
      },
    },
    required: ["edits"],
  };
}

export function buildDshToolDefinitions(
  rawConfig?: unknown,
): { config: ResolvedDshPluginConfig; definitions: DshToolDefinition[] } {
  const config = resolveDshPluginConfig(rawConfig);
  const byName: Record<ToolName, () => DshToolDefinition> = {
    batch_search: () =>
      defineTool(
        "batch_search",
        "Parallel workspace search that replaces repeated pwsh shell searches (Get-ChildItem, Select-String, rg, git grep/status/log): one call batches up to 20 text, regex, symbol (def-first), related (imports/tests/co-change), fuzzy, glob, or read-only git queries. type=glob takes pattern like src/**/*.ts (no |); enclosing=true expands fn/class; multiline spans lines. path rel/abs; glob/fileType; skips lockfiles, *.min.*, *.map. Electron .asar archives work without extraction via virtual paths: path='.../app.asar' (whole archive) or '.../app.asar/out/shared/foo.js' (entry/dir) for text/regex/symbol/glob/fuzzy. Defaults: outputMode=content, caseSensitive=true, contextLines=0, maxResults=40, maxChars=8500 (8800B max); glob sortBy=path.",
        batchSearchParameters(),
        (args) => runBatchSearch(args as unknown as BatchSearchInput),
      ),
    quick_outline: () =>
      defineTool(
        "quick_outline",
        "Fast symbol/section outlines or signatures-only skeleton (mode='skeleton') for large files; replaces pwsh Get-Content/type or shell grep when you need file structure before reading. Supports TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; also accepts Electron .asar virtual entry paths (e.g. app.asar/out/main.js). Prefer 5-8 medium/large files, more for small files or skeleton, max 40. maxChars default 8500; 8800B UTF-8 max.",
        quickOutlineParameters(),
        (args) => runQuickOutline(args as unknown as QuickOutlineInput),
      ),
    read_slices: () =>
      defineTool(
        "read_slices",
        "Batch targeted file reads (line ranges, 1-based slices, or symbol bodies) in one call; replaces repeated pwsh Get-Content/cat/type. Prefer 5-8 medium/large files or parallel native reads for >150 known lines. Supports TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; also reads Electron .asar virtual entry paths (e.g. app.asar/out/main.js) without extraction. symbols: 'path::sym1,Cls.m'; lineRanges: 'path:start-end,s2-e2'; slices: 1-based [start,end]. maxChars 8500; 8800B cap.",
        readSlicesParameters(),
        (args) => runReadSlices(args as unknown as ReadSlicesInput),
      ),
    run_checks: () =>
      defineTool(
        "run_checks",
        `Batch >=2 independent non-interactive shell commands concurrently; replaces sequential pwsh test/lint/typecheck calls. Defaults CI=1 when unset (override with empty CI=). outputMode defaults to 'compact' (1-line pass summary + failures); use 'full' ONLY to inspect passing (exit-0) warnings. concurrency default 4; failFast aborts remaining cmds on first failure; per-cmd timeoutSec default 60; shared ${MCP_CALL_BUDGET_SEC}s budget. maxChars default 8000; 8800 UTF-8 bytes total; command.cwd overrides; name is label.`,
        runChecksParameters(),
        async (args, sessionRoot) => {
          if ("replay" in args || "offset" in args) {
            const page = sessionRoot && sessionRoot === args.cwd && Array.isArray(args.commands) && !args.commands.length
              && replayPage("dsh",sessionRoot,args.replay,args.offset);
            return page ? {text:JSON.stringify(page),isError:false} : {text:"Replay unavailable",isError:true};
          }
          return runChecks(
          args as unknown as RunChecksInput, undefined,
          sessionRoot && args.cwd === sessionRoot ? "dsh" : "off",
          );
        },
      ),
    apply_edits: () =>
      defineTool(
        "apply_edits",
        `Atomic multi-file edits with optional inline verification; use instead of chained pwsh file rewrites. One edits entry per file; copy exact current target text. Omit line bounds for a unique target; 1-based bounds. bestEffort writes valid files per file. dryRun validates only. verify cmd in cwd after writes (60s/4000 chars, ${MCP_CALL_BUDGET_SEC}s max, CI=1). diff shows +-2 lines. 8800B UTF-8 max. Use create XOR hunks; overwrite replaces files; replaceAll covers scope.`,
        applyEditsParameters(),
        (args) => runApplyEdits(args as unknown as ApplyEditsInput),
      ),
  };
  return {
    config,
    definitions: config.tools.map((toolName) => byName[toolName]()),
  };
}

function makeLogger(ctx: DshContext): (message: string, err?: unknown) => void {
  return (message: string, err?: unknown) => {
    const text = err === undefined ? message : `${message}: ${err instanceof Error ? err.message : String(err)}`;
    try {
      const root = ctx.logger;
      const logger =
        typeof root === "function"
          ? (root as (name?: string) => DshLogger)("agent-fast")
          : root;
      if (logger && typeof logger.warn === "function") {
        logger.warn(text);
        return;
      }
    } catch {
      // fall through to stderr
    }
    try {
      process.stderr.write(`[agent-fast] ${text}\n`);
    } catch {
      // ignore diagnostics failure
    }
  };
}

function registerEffect(ctx: DshContext, fn: () => () => void): void {
  if (typeof ctx.effect === "function") {
    ctx.effect(fn);
    return;
  }
  const dispose = fn();
  if (typeof dispose === "function") {
    // No lifecycle service in this host mock; keep the disposer unused.
  }
}

/**
 * Plugin entrypoint. Every registration is failure-isolated: an internal
 * error warns but never fails a DSH request or tool call.
 */
export function apply(ctx: DshContext, rawConfig?: unknown): void {
  const warn = makeLogger(ctx);
  let config: ResolvedDshPluginConfig;
  let definitions: DshToolDefinition[];
  try {
    const built = buildDshToolDefinitions(rawConfig);
    config = built.config;
    definitions = built.definitions;
    for (const message of config.warnings) warn(message);
  } catch (err) {
    warn("Failed to build agent-fast DSH tool definitions", err);
    return;
  }

  for (const definition of definitions) {
    try {
      registerEffect(ctx, () => ctx.tools.register(definition));
    } catch (err) {
      warn(`Failed to register agent-fast DSH tool ${definition.name}`, err);
    }
  }

  if (config.interceptPwsh) {
    try {
      if (typeof ctx.on !== "function") {
        warn("DSH context does not expose ctx.on; pwsh fast path disabled");
      } else {
        const interceptor = createPwshFastPathInterceptor({ warn });
        registerEffect(ctx, () => ctx.on!("tools/execute", interceptor.listener));
      }
    } catch (err) {
      warn("Failed to register agent-fast DSH pwsh fast-path listener", err);
    }
  }


  try {
    if (typeof ctx.on !== "function") {
      warn("DSH context does not expose ctx.on; snapshot injection disabled");
      return;
    }
    const attemptedSessions = new WeakSet<object>();
    ctx.on("agent/pre-step", async (payload: any, next: () => Promise<any>) => {
      let decision = await next();
      try {
        if (!decision || decision.kind === "reject") return decision;
        const agent = payload?.agent as DshAgent | undefined;
        const session = agent?.session;
        if (!session || typeof session !== "object") return decision;
        if (!Array.isArray(decision.messages)) return decision;
        if (!payload?.signal?.aborted) decision = enrichStep(decision, session);
        if (!config.snapshot || attemptedSessions.has(session)) return decision;
        if (payload?.step === 1 && decision.messages.length === 0) return decision;
        if (payload?.signal?.aborted) return decision;
        if (await sessionHasSnapshot(agent)) {
          attemptedSessions.add(session);
          return decision;
        }
        attemptedSessions.add(session);
        const message = await buildSnapshotMessage(session.header?.cwd);
        if (!message || payload?.signal?.aborted) return decision;
        return { ...decision, messages: [...decision.messages, message] };
      } catch (err) {
        warn("Workspace snapshot injection skipped", err);
        return decision;
      }
    });
  } catch (err) {
    warn("Failed to register agent-fast DSH pre-step listener", err);
  }
}


// Inspect the accepted decision, never the full event log (which survives compaction).
function enrichStep(decision: any, session: any) {
  const users = decision.messages.filter((m:any) => m?.role === "user" && m.source?.kind === "user");
  if (users.length !== 1 || users[0].content?.length !== 1 || users[0].content[0].type !== "text") return decision;
  const visible:string[] = [];
  if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === "function") {
    for (const seq of session.surface.nodes.slice(-128)) {
      const e = session.eventAt(seq);
      if (e?.type === "user/message" && e.data?.source?.kind === "agent-fast-evidence")
        visible.push(e.data.content[0].text);
    }
  }
  const text = evidence("dsh",session.header?.cwd,users[0].content[0].text,visible);
  if (!text) return decision;
  const message = {...buildSnapshotUserMessage(text),source:{kind:"agent-fast-evidence"}};
  return {...decision,messages:[...decision.messages,message]};
}
