import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isSeq, parseDocument, stringify } from "yaml";
import { getBudgetPolicy, resolveToolsForHost } from "../core/budget.js";
import type {
  AdapterContext,
  DshTransport,
  HostAdapter,
  ToolName,
  ToolProfile,
} from "../types/adapter.js";
import {
  buildRoutingRulesMarkdown,
  findExecutable,
  pathExists,
  readTextFileSafe,
  writeTextFileAtomic,
} from "./fs-helpers.js";

const ENTRY_ID = "agent-fast-dsh";
const LEGACY_ENTRY_ID = "agent-fast-mcp";
const PLUGIN_DIR = "agent-fast";
const PLUGIN_FILENAME = "dsh-plugin.mjs";
const PLUGIN_REL_NAME = `./${PLUGIN_DIR}/${PLUGIN_FILENAME}`;
const PROFILES: readonly ToolProfile[] = ["default", "minimal", "readonly", "full"];
const RESTART_NOTE =
  "DSH ACP profiles apply startup patches: restart DSH or open a new DSH session to load the change.";

function resolveTransport(transport: DshTransport | undefined): DshTransport {
  return transport === "mcp" ? "mcp" : "native";
}

function dshPaths(ctx: AdapterContext) {
  const home = ctx.env.DSH_HOME?.trim() || "~/.dsh";
  const dir = /^~(?:[\\/]|$)/.test(home) ? path.join(ctx.homeDir, home.slice(2)) : home;
  return {
    dir: path.resolve(dir),
    patch: path.resolve(dir, "cordis.patch.yml"),
    rules: path.resolve(dir, "AGENTS.md"),
    pluginDir: path.resolve(dir, PLUGIN_DIR),
    pluginFile: path.resolve(dir, PLUGIN_DIR, PLUGIN_FILENAME),
  };
}

async function readConfig(file: string) {
  const bytes = await fs.readFile(file).catch((err) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (!bytes) return undefined;
  // Reject invalid UTF-8 instead of silently replacing bytes in user instructions.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function saveConfig(file: string, original: string | undefined, output: string) {
  const target = original === undefined ? file : await fs.realpath(file);
  const mode = original === undefined ? 0o600 : (await fs.stat(target)).mode & 0o777;
  await writeTextFileAtomic(target, output, mode);
}

async function readFileIfExists(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

const RULES_START = "<!-- agent-fast:dsh:start -->";
const RULES_END = "<!-- agent-fast:dsh:end -->";

async function readRules(file: string) {
  return draftRules(file, await readConfig(file));
}

export function draftRules(file: string, raw?: string) {
  const source = raw ?? "";
  const start = source.indexOf(RULES_START);
  const end = source.indexOf(RULES_END);
  if ((start < 0) !== (end < 0) || end < start ||
      source.lastIndexOf(RULES_START) !== start || source.lastIndexOf(RULES_END) !== end) {
    throw new Error(`Ambiguous agent-fast markers in ${file}. No changes made.`);
  }

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const present = start >= 0;
  const before = present ? source.slice(0, start) : source;
  const after = present ? source.slice(end + RULES_END.length) : "";
  function render(tools?: ToolName[], transport: DshTransport = "native") {
    if (!tools) {
      if (!present) return source;
      // Remove only the separator and newline added when appending our block.
      return before.replace(/(?:\r?\n){2}$/, "") + after.replace(/^\r?\n/, "");
    }
    const body = buildRoutingRulesMarkdown("dsh", tools, undefined, transport).replaceAll("\n", eol);
    const block = [RULES_START, body, RULES_END].join(eol);
    if (present) return before + block + after;
    return source + (source ? eol + eol : "") + block + eol;
  }
  return {
    render,
    present,
    matches: (tools: ToolName[], transport: DshTransport = "native") =>
      render(tools, transport) === source,
    async update(dryRun: boolean, tools?: ToolName[], transport: DshTransport = "native") {
      const output = render(tools, transport);
      if (output === source) return false;
      if (!dryRun) await saveConfig(file, raw, output);
      return true;
    },
  };
}

interface Row {
  id?: string;
  name?: string;
  config?: {
    profile?: string;
    snapshot?: boolean;
    interceptPwsh?: boolean;
    serverName?: string;
    servers?: Record<string, unknown>;
    command?: string;
    args?: string[];
    transport?: string;
  };
  insert?: Row[];
}

interface ManagedEntry {
  index: number;
  row: Row;
}

interface ClassifiedPatch {
  rows: Row[];
  native?: ManagedEntry;
  legacy?: ManagedEntry;
}

function conflictError(file: string): Error {
  return new Error(`Conflicting or customized agent-fast entry in ${file}. No changes made.`);
}

function buildLegacyPatch(command: string, entry: string, tools: string): Row {
  return {
    insert: [{
      id: LEGACY_ENTRY_ID,
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: "agent-fast",
        transport: "stdio",
        command,
        args: [entry, "--host", "dsh", "--tools", tools],
      },
    }],
  };
}

function desiredLegacyPatch(ctx: AdapterContext, tools: ToolName[]): Row {
  return buildLegacyPatch(
    process.execPath,
    path.join(ctx.distDir, "mcp-server.mjs"),
    tools.join(","),
  );
}

function claimsLegacyServer(row: Row): boolean {
  return row?.id === LEGACY_ENTRY_ID || row?.config?.serverName === "agent-fast" ||
    Object.hasOwn(row?.config?.servers ?? {}, "agent-fast");
}

function claimsLegacyPatch(row: Row): boolean {
  return claimsLegacyServer(row) ||
    (Array.isArray(row?.insert) && row.insert.some(claimsLegacyServer));
}

function isValidLegacyPatch(row: Row): boolean {
  const inserted = Array.isArray(row?.insert) ? row.insert : [];
  if (inserted.length !== 1) return false;
  const nested = inserted[0];
  const config = nested?.config;
  const command = config?.command;
  const entry = config?.args?.[0];
  const tools = config?.args?.[4];
  if (
    nested?.id !== LEGACY_ENTRY_ID ||
    typeof command !== "string" ||
    typeof entry !== "string" ||
    typeof tools !== "string" ||
    path.basename(entry) !== "mcp-server.mjs"
  ) {
    return false;
  }
  // Allow a previous installation to point at a different Node or package path.
  return isDeepStrictEqual(row, buildLegacyPatch(command, entry, tools));
}

function nativeRowClaims(row: Row): boolean {
  if (row?.id === ENTRY_ID) return true;
  if (typeof row?.name === "string") {
    const normalized = row.name.replaceAll("\\", "/");
    return normalized.endsWith(`${PLUGIN_DIR}/${PLUGIN_FILENAME}`);
  }
  return false;
}

function claimsNativePatch(row: Row): boolean {
  return nativeRowClaims(row) ||
    (Array.isArray(row?.insert) && row.insert.some(nativeRowClaims));
}

export function buildNativePatch(
  profile: ToolProfile,
  snapshot = true,
  interceptPwsh = true,
): Row {
  return {
    insert: [{
      id: ENTRY_ID,
      name: PLUGIN_REL_NAME,
      config: { profile, snapshot, interceptPwsh },
    }],
  };
}

function isValidNativePatch(row: Row): boolean {
  const inserted = Array.isArray(row?.insert) ? row.insert : [];
  if (inserted.length !== 1) return false;
  const nested = inserted[0];
  if (nested?.id !== ENTRY_ID || nested?.name !== PLUGIN_REL_NAME) return false;
  const config = nested.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  const record = config as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.length !== 3 ||
    keys[0] !== "interceptPwsh" ||
    keys[1] !== "profile" ||
    keys[2] !== "snapshot"
  ) {
    return false;
  }
  if (typeof record.profile !== "string" || !PROFILES.includes(record.profile as ToolProfile)) {
    return false;
  }
  if (typeof record.snapshot !== "boolean" || typeof record.interceptPwsh !== "boolean") {
    return false;
  }
  return isDeepStrictEqual(
    row,
    buildNativePatch(record.profile as ToolProfile, record.snapshot, record.interceptPwsh),
  );
}

// A global Cordis patch is a sequence, including when it is empty ([]).
// Preserve unrelated YAML verbatim, especially DSH's custom !!js expressions.
export function parsePatch(source: string, file: string): { rows: Row[] } {
  const doc = parseDocument(source, { keepSourceTokens: true, prettyErrors: false });
  const seq = doc.contents;
  if (doc.errors.length || !isSeq(seq) || !seq.srcToken) {
    throw new Error(`Expected a YAML patch list in ${file}. No changes made.`);
  }
  return { rows: doc.toJS() as Row[] };
}

export function classifyPatch(source: string, file: string): ClassifiedPatch {
  const { rows } = parsePatch(source, file);
  const nativeIndices: number[] = [];
  const legacyIndices: number[] = [];
  rows.forEach((row, index) => {
    if (claimsNativePatch(row)) nativeIndices.push(index);
    if (claimsLegacyPatch(row)) legacyIndices.push(index);
  });
  if (nativeIndices.length > 1 || legacyIndices.length > 1) {
    throw conflictError(file);
  }
  const nativeIndex = nativeIndices[0];
  const legacyIndex = legacyIndices[0];
  if (nativeIndex !== undefined && legacyIndex !== undefined && nativeIndex === legacyIndex) {
    throw conflictError(file);
  }
  if (nativeIndex !== undefined && !isValidNativePatch(rows[nativeIndex]!)) {
    throw conflictError(file);
  }
  if (legacyIndex !== undefined && !isValidLegacyPatch(rows[legacyIndex]!)) {
    throw conflictError(file);
  }
  return {
    rows,
    native: nativeIndex === undefined ? undefined : { index: nativeIndex, row: rows[nativeIndex]! },
    legacy: legacyIndex === undefined ? undefined : { index: legacyIndex, row: rows[legacyIndex]! },
  };
}

type PatchAction =
  | { kind: "insert"; next: Row }
  | { kind: "replace"; index: number; next: Row }
  | { kind: "remove"; index: number };

export function editPatchSource(source: string, file: string, action: PatchAction): string {
  const doc = parseDocument(source, { keepSourceTokens: true, prettyErrors: false });
  const seq = doc.contents;
  if (doc.errors.length || !isSeq(seq) || !seq.srcToken) {
    throw new Error(`Expected a YAML patch list in ${file}. No changes made.`);
  }
  const rows: Row[] = doc.toJS() as Row[];
  const tokens = seq.srcToken;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const start = seq.range[0];
  const flow = tokens.type === "flow-collection";
  const indent = " ".repeat(tokens.indent);
  const renderItem = (item: Row): string =>
    flow
      ? JSON.stringify(item)
      : stringify([item], { lineWidth: 0 }).trimEnd().replaceAll("\n", eol + indent);

  if (action.kind === "insert") {
    const item = renderItem(action.next);
    const at = flow ? start + 1 : start;
    const separator = flow ? (rows.length ? "," : "") : eol + indent;
    return source.slice(0, at) + item + separator + source.slice(at);
  }

  const node = seq.items[action.index];
  if (!node?.range) throw new Error(`Cannot locate agent-fast in ${file}`);
  const [from, to] = node.range;
  if (action.kind === "replace") {
    const item = renderItem(action.next);
    if (flow) return source.slice(0, from) + item + source.slice(to);
    const dash = tokens.items[action.index]!.start.find(t => t.type === "seq-item-ind")!;
    return source.slice(0, dash.offset) + item + eol + source.slice(to);
  }

  if (flow) {
    if (rows.length === 1) return source.slice(0, from) + source.slice(to);
    // Remove just one adjacent comma, keeping comments around it.
    const comma = tokens.items[action.index || 1]!.start.find(t => t.type === "comma")!;
    return action.index === 0
      ? source.slice(0, from) + source.slice(to, comma.offset) + source.slice(comma.offset + 1)
      : source.slice(0, comma.offset) + source.slice(comma.offset + 1, from) + source.slice(to);
  }
  const dash = tokens.items[action.index]!.start.find(t => t.type === "seq-item-ind")!;
  const replacement = rows.length === 1 ? "[]" + eol : "";
  return source.slice(0, dash.offset) + replacement + source.slice(to);
}

async function updatePatch(
  file: string,
  raw: string | undefined,
  source: string,
  initial: ClassifiedPatch,
  dryRun: boolean,
  desired?: { transport: DshTransport; patch: Row },
): Promise<boolean> {
  const originalManaged = new Set<number>();
  if (initial.native) originalManaged.add(initial.native.index);
  if (initial.legacy) originalManaged.add(initial.legacy.index);
  const originalNonManaged = initial.rows.filter((_, index) => !originalManaged.has(index));

  let next = source;
  for (let guard = 0; guard < 16; guard++) {
    const current = classifyPatch(next, file);
    if (!desired) {
      const indices = [current.native?.index, current.legacy?.index].filter(
        (index): index is number => index !== undefined,
      );
      if (indices.length === 0) break;
      next = editPatchSource(next, file, { kind: "remove", index: Math.min(...indices) });
      continue;
    }
    const target = desired.transport === "native" ? current.native : current.legacy;
    const other = desired.transport === "native" ? current.legacy : current.native;
    if (target && !other) {
      if (isDeepStrictEqual(target.row, desired.patch)) break;
      next = editPatchSource(next, file, {
        kind: "replace",
        index: target.index,
        next: desired.patch,
      });
      continue;
    }
    if (target && other) {
      next = editPatchSource(next, file, { kind: "remove", index: other.index });
      continue;
    }
    if (!target && other) {
      next = editPatchSource(next, file, {
        kind: "replace",
        index: other.index,
        next: desired.patch,
      });
      continue;
    }
    next = editPatchSource(next, file, { kind: "insert", next: desired.patch });
  }

  if (next === source) return false;

  const final = classifyPatch(next, file);
  if (desired) {
    const target = desired.transport === "native" ? final.native : final.legacy;
    const other = desired.transport === "native" ? final.legacy : final.native;
    if (!target || other || !isDeepStrictEqual(target.row, desired.patch)) {
      throw new Error(`Cannot safely update ${file}. No changes made.`);
    }
  } else if (final.native || final.legacy) {
    throw new Error(`Cannot safely update ${file}. No changes made.`);
  }
  const finalManaged = new Set<number>();
  if (final.native) finalManaged.add(final.native.index);
  if (final.legacy) finalManaged.add(final.legacy.index);
  const finalNonManaged = final.rows.filter((_, index) => !finalManaged.has(index));
  if (!isDeepStrictEqual(finalNonManaged, originalNonManaged)) {
    throw new Error(`Cannot safely update ${file}. No changes made.`);
  }
  if (!dryRun) await saveConfig(file, raw, next);
  return true;
}

async function readPatch(file: string) {
  const raw = await readConfig(file);
  const source = raw ?? "[]\n";
  const state = classifyPatch(source, file);
  return {
    raw,
    source,
    native: state.native,
    legacy: state.legacy,
    async update(
      dryRun: boolean,
      desired?: { transport: DshTransport; patch: Row },
    ) {
      return updatePatch(file, raw, source, state, dryRun, desired);
    },
  };
}

async function readDistPlugin(ctx: AdapterContext): Promise<Buffer> {
  const file = path.join(ctx.distDir, PLUGIN_FILENAME);
  try {
    return await fs.readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `Missing built DSH plugin at ${file}. Run "npm run build" before installing with --targets dsh.`,
      );
    }
    throw err;
  }
}

async function validatePluginFile(file: string) {
  const text = await readTextFileSafe(file);
  if (text !== null && !text.startsWith("// agent-fast native DSH Cordis plugin ")) {
    throw new Error(`${file}: unmanaged DSH plugin; refusing to overwrite or remove`);
  }
}

async function removePluginFile(
  paths: ReturnType<typeof dshPaths>,
  dryRun: boolean,
): Promise<boolean> {
  const existed = await pathExists(paths.pluginFile);
  if (!existed) return false;
  if (!dryRun) {
    await fs.rm(paths.pluginFile, { force: true });
    try {
      const remaining = await fs.readdir(paths.pluginDir);
      if (remaining.length === 0) await fs.rmdir(paths.pluginDir);
    } catch {
      // Leave a non-empty or already-removed directory untouched.
    }
  }
  return true;
}

function profileFromNative(row: Row): ToolProfile {
  const profile = row.insert?.[0]?.config?.profile;
  return PROFILES.includes(profile as ToolProfile) ? (profile as ToolProfile) : "default";
}

export const dshAdapter: HostAdapter = {
  id: "dsh",
  displayName: "DeepSeek Harness (DSH)",
  deliveryMode: "plugin",
  defaultTools: resolveToolsForHost("dsh"),
  budget: getBudgetPolicy("dsh"),

  async detect(ctx) {
    const { patch: file, rules: rulesFile, pluginFile } = dshPaths(ctx);
    const binaryPath = await findExecutable("dsh", ctx.env);
    const installed = Boolean(binaryPath || await pathExists(path.dirname(file)));
    const details = [`DSH patch: ${file}`];
    if (binaryPath) details.push(`DSH binary: ${binaryPath}`);
    const warnings: string[] = [];
    let configured = false;
    try {
      const patch = await readPatch(file);
      const rules = await readRules(rulesFile);
      const native = patch.native;
      const legacy = patch.legacy;
      const distFile = path.join(ctx.distDir, PLUGIN_FILENAME);
      const distExists = await pathExists(distFile);
      const pluginExists = await pathExists(pluginFile);
      if (rules.present) details.push(`Tool routing block: ${rulesFile}`);

      if (native) {
        const profile = profileFromNative(native.row);
        const tools = resolveToolsForHost("dsh", profile);
        details.push(`Native plugin row: ${ENTRY_ID} (${PLUGIN_REL_NAME})`);
        details.push(`agent-fast DSH profile: ${profile}`);
        const interceptPwsh = native.row.insert?.[0]?.config?.interceptPwsh === true;
        details.push(`pwsh read-only fast path: ${interceptPwsh ? "enabled" : "disabled"}`);
        if (pluginExists) {
          details.push(`Plugin file: ${pluginFile}`);
          if (distExists) {
            const [installedBytes, distBytes] = await Promise.all([
              fs.readFile(pluginFile),
              fs.readFile(distFile),
            ]);
            if (!installedBytes.equals(distBytes)) {
              warnings.push(
                `Installed DSH plugin at ${pluginFile} is out of date with ${distFile}. Reinstall with --targets dsh.`,
              );
            }
          } else {
            warnings.push(
              `Missing build artifact ${distFile}. Run npm run build and reinstall with --targets dsh.`,
            );
          }
        } else {
          warnings.push(`Missing DSH plugin file ${pluginFile}. Reinstall with --targets dsh.`);
          if (!distExists) {
            warnings.push(`Missing build artifact ${distFile}. Run npm run build first.`);
          }
        }
        if (legacy) {
          warnings.push(
            `Legacy agent-fast MCP registration remains in ${file}. Reinstall with --targets dsh to finish migration.`,
          );
        }
        if (!rules.present) {
          warnings.push(`Missing tool routing in ${rulesFile}. Reinstall with --targets dsh.`);
        } else if (!rules.matches(tools, "native")) {
          warnings.push(`Missing or outdated tool routing in ${rulesFile}. Reinstall with --targets dsh.`);
        }
        configured = pluginExists && rules.present;
      } else if (legacy) {
        const profile = PROFILES.find(p =>
          isDeepStrictEqual(legacy.row, desiredLegacyPatch(ctx, resolveToolsForHost("dsh", p))),
        );
        details.push(`MCP fallback row: ${LEGACY_ENTRY_ID}`);
        if (profile) details.push(`agent-fast MCP profile: ${profile}`);
        if (!profile || !await pathExists(path.join(ctx.distDir, "mcp-server.mjs"))) {
          warnings.push("Unexpected DSH server path or tool list. Reinstall with --targets dsh.");
        }
        if (!rules.present) {
          warnings.push(`Missing tool routing in ${rulesFile}. Reinstall with --targets dsh.`);
        } else if (
          !profile ||
          !rules.matches(resolveToolsForHost("dsh", profile), "mcp")
        ) {
          warnings.push(`Missing or outdated tool routing in ${rulesFile}. Reinstall with --targets dsh.`);
        }
        configured = rules.present && Boolean(profile);
      } else if (rules.present) {
        warnings.push("DSH routing rules exist without an agent-fast registration.");
      }

      if (native || legacy) {
        details.push(
          "Restart note: DSH ACP profiles apply startup patches; restart DSH or open a new session after plugin changes.",
        );
      }
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
    return {
      installed,
      configured,
      binaryPath,
      configPaths: [file, rulesFile, pluginFile],
      details,
      warnings,
    };
  },

  async plan(ctx, opts) {
    const transport = resolveTransport(opts.dshTransport);
    const tools = resolveToolsForHost("dsh", opts.profile);
    const paths = dshPaths(ctx);
    const interceptPwsh = opts.dshInterceptPwsh ?? true;
    const actions = transport === "native"
      ? [
        `Copy agent-fast DSH plugin to ${paths.pluginFile}`,
        `Register agent-fast native plugin (${opts.profile}, interceptPwsh=${interceptPwsh}) in ${paths.patch} for all DSH profiles`,
        `Install tool routing for the ${opts.profile} profile in ${paths.rules}`,
      ]
      : [
        `Register agent-fast via @deepseek-ai/dsh-mcp-client (${opts.profile}) in ${paths.patch} for all DSH profiles`,
        `Remove the managed native plugin row/file if present`,
        `Install tool routing for the ${opts.profile} profile in ${paths.rules}`,
      ];
    return {
      host: "dsh",
      deliveryMode: transport === "mcp" ? "mcp-trimmed" : "plugin",
      tools,
      actions,
      warnings: [RESTART_NOTE],
    };
  },

  async install(ctx, opts) {
    const transport = resolveTransport(opts.dshTransport);
    const tools = resolveToolsForHost("dsh", opts.profile);
    const paths = dshPaths(ctx);
    const changes: string[] = [];
    await validatePluginFile(paths.pluginFile);
    const patch = await readPatch(paths.patch);
    const rules = await readRules(paths.rules);
    const pluginBytes = transport === "native" ? await readDistPlugin(ctx) : undefined;
    const interceptPwsh = opts.dshInterceptPwsh ?? true;
    const desiredPatch = transport === "native"
      ? buildNativePatch(opts.profile, true, interceptPwsh)
      : desiredLegacyPatch(ctx, tools);

    // Validate both mutations before touching any file.
    const patchWillChange = await patch.update(true, { transport, patch: desiredPatch });
    const rulesWillChange = await rules.update(true, tools, transport);

    if (transport === "native") {
      const existing = await readFileIfExists(paths.pluginFile);
      const needsCopy = !existing || !pluginBytes || !existing.equals(pluginBytes);
      if (needsCopy) {
        if (!opts.dryRun) {
          await writeTextFileAtomic(paths.pluginFile, pluginBytes!.toString("utf8"), 0o644);
        }
        changes.push(`Copy agent-fast DSH plugin to ${paths.pluginFile}`);
      }
    } else {
      const removed = await removePluginFile(paths, opts.dryRun);
      if (removed) changes.push(`Remove agent-fast DSH plugin file ${paths.pluginFile}`);
    }

    if (patchWillChange) {
      if (!opts.dryRun) await patch.update(false, { transport, patch: desiredPatch });
      if (transport === "native" && patch.legacy) {
        changes.push(
          `Migrate ${paths.patch} from legacy @deepseek-ai/dsh-mcp-client to the agent-fast native plugin (${opts.profile})`,
        );
      } else {
        changes.push(
          transport === "native"
            ? `Register agent-fast native plugin (${opts.profile}, interceptPwsh=${interceptPwsh}) in ${paths.patch} for all DSH profiles`
            : `Register agent-fast MCP fallback (${opts.profile}) in ${paths.patch} for all DSH profiles`,
        );
      }
    }
    if (rulesWillChange) {
      if (!opts.dryRun) await rules.update(false, tools, transport);
      changes.push(`Install tool routing for the ${opts.profile} profile in ${paths.rules}`);
    }

    return {
      host: "dsh",
      status: opts.dryRun ? "dry-run" : "installed",
      deliveryMode: transport === "mcp" ? "mcp-trimmed" : "plugin",
      tools,
      changes,
      warnings: changes.length ? [RESTART_NOTE] : [],
    };
  },

  async uninstall(ctx, opts) {
    const paths = dshPaths(ctx);
    await validatePluginFile(paths.pluginFile);
    const patch = await readPatch(paths.patch);
    const rules = await readRules(paths.rules);
    const patchWillChange = await patch.update(true);
    const rulesWillChange = await rules.update(true);
    const pluginExists = await pathExists(paths.pluginFile);
    const changes: string[] = [];

    if (pluginExists) {
      if (!opts.dryRun) await removePluginFile(paths, false);
      changes.push(`Remove agent-fast DSH plugin file ${paths.pluginFile}`);
    }
    if (patchWillChange) {
      if (!opts.dryRun) await patch.update(false);
      changes.push(`Remove agent-fast DSH registration from ${paths.patch}`);
    }
    if (rulesWillChange) {
      if (!opts.dryRun) await rules.update(false);
      changes.push(`Remove tool routing from ${paths.rules}`);
    }

    return {
      host: "dsh",
      status: !changes.length ? "not-installed" : opts.dryRun ? "dry-run" : "uninstalled",
      changes,
      warnings: [],
    };
  },

  async doctor(ctx) {
    const det = await this.detect(ctx);
    return {
      host: "dsh",
      displayName: this.displayName,
      deliveryMode: this.deliveryMode,
      detected: det.installed,
      configured: det.configured,
      healthy: (!det.installed || det.configured) && !det.warnings.length,
      summary: det.warnings.length
        ? "Check DSH configuration"
        : det.configured
          ? "Agent-fast DSH plugin and tool routing configured"
          : det.installed
            ? "Detected (not configured)"
            : "Not detected",
      details: det.details,
      warnings: det.warnings,
    };
  },
};
