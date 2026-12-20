import { isPreviousRouting } from "./antigravity-audit.mjs";
import { createHash } from "node:crypto";
import { plugin, workflow, planProvider, ProviderError } from "./antigravity.mjs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../packages/", import.meta.url));
const dist = path.join(root, "agent-fast/dist");
const supported = {
  fast: ["codex", "claude", "dsh", "antigravity", "pi"],
  docs: ["codex", "claude", "dsh", "antigravity", "qoder", "zcode"],
};
const codexHooks = ".codex/hooks.json";
const toml = ".codex/config.toml";
const settings = ".claude/settings.json";
const patch = ".dsh/cordis.patch.yml";

const stopScript = "plan_root_cause_hook.py";
const deliveryGateScript = "plan_delivery_gate.py";

function conflict(file) {
  throw new Error(`${file}: invalid, modified or conflicting configuration. Resolve manually before installing.`);
}

function object(value, file) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) conflict(file);
  return value;
}

// Compare decimal digits and scale before and after serialization. Converting
// both sides to doubles would hide rounding in fractional and exponent forms.
function decimal(token) {
  const [mantissa, exponent = "0"] = token.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = (whole + fraction).replace(/^[-0]+/, "");
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const significant = digits.slice(0, end);
  return significant + "e" + (Number(exponent) - fraction.length + digits.length - significant.length);
}

function lossless(token) {
  const value = Number(token);
  if (!Number.isFinite(value) || Object.is(value, -0)) return false;
  if (value === 0) return !/[1-9]/.test(token.split(/[eE]/)[0]);
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  return decimal(token) === decimal(String(value));
}

// JSON.parse accepts duplicate keys and rounds numbers. Reject lossy rewrites.
export function parseJson(text, file) {
  let doc;
  try { doc = JSON.parse(text); } catch { conflict(file); }
  const keys = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === "{") keys.push(new Set());
    else if (token === "}") keys.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      if (keys.at(-1).has(key)) conflict(file);
      keys.at(-1).add(key);
    } else if (/^-?\d/.test(token) && !lossless(token)) conflict(file);
  }
  return object(doc, file);
}

async function stat(file) {
  try { return await lstat(file); } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

async function disk(home, file) {
  let current = home;
  for (const part of file.split("/")) {
    current = path.join(current, part);
    const info = await stat(current);
    if (!info) return null;
    if (current === path.join(home, file)) {
      if (!info.isFile() || info.nlink !== 1) conflict(file);
      return readFile(current);
    }
    if (!info.isDirectory()) conflict(file);
  }
}

function templates(request) {
  try {
    return JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3",
      ["-ISB", fileURLToPath(new URL("./planner-docs.py", import.meta.url))], {
        input: JSON.stringify(request), encoding: "utf8", stdio: "pipe",
      }));
  } catch {
    throw new Error("Cannot render hook configuration. Check Python 3.9+ and existing Codex handlers.");
  }
}

export async function planInstall({ home, module, host, replaceAgyFast = false, skipWorkflow = false, readFile: read }) {
  if (typeof module !== "string" || !Object.hasOwn(supported, module) || !supported[module].includes(host))
    throw new Error(`Unsupported module/host combination: ${module}/${host}`);
  if (typeof home !== "string" || !path.isAbsolute(home) || /[\x00-\x1f]/.test(home)
      || (process.platform !== "win32" && home.includes("\\"))) throw new Error("Expected safe absolute home");
  home = path.resolve(home);
  if (!read && (await stat(home))?.isSymbolicLink()) conflict("home");
  const changes = [], warnings = [], inputs = new Map();
  async function get(file) {
    if (!inputs.has(file)) inputs.set(file, await (read ? read(file) : disk(home, file)));
    return inputs.get(file);
  }
  async function text(file) {
    const bytes = await get(file);
    if (bytes === null) return "";
    const value = bytes.toString();
    if (!Buffer.from(value).equals(bytes) || value.includes("\0")) conflict(file);
    return value;
  }
  async function json(file) {
    return await get(file) === null ? {} : parseJson(await text(file), file);
  }
  async function put(file, data, { exclusive = false, mode } = {}) {
    const before = await get(file);
    const after = Buffer.from(data);
    if (before?.equals(after)) return;
    if (exclusive && before !== null) {
      if (file === workflow) throw new ProviderError("workflow_conflict");
      if (replaceAgyFast && file === plugin + "rules/AGENTS.md" &&
          isPreviousRouting(createHash("sha256").update(before).digest("hex"))) {
        changes.push({ path: file, before, after, module });
        return;
      }
      if (file.startsWith(plugin)) throw new ProviderError("plugin_conflict");
      conflict(file);
    }
    changes.push({ path: file, before, after, module, ...(mode ? { mode } : {}) });
  }
  async function writeJson(file, doc) {
    if (!equal(await json(file), doc)) await put(file, JSON.stringify(doc, null, 2) + "\n");
  }
  const asset = (file, data, mode) => put(file, data, { exclusive: true, mode });
  const guards = [];
  const context = { skipWorkflow, replaceAgyFast, guards, home, host, get, warnings, text, json, put, writeJson, asset };
  if (module === "fast" || host === "dsh" || host === "codex") {
    context.api = await import("../packages/agent-fast/dist/planning/index.mjs").catch(() => {
      throw new Error("Missing configuration helpers. Run npm --prefix packages/agent-fast run build.");
    });
  }
  if (host === "dsh" && process.env.DSH_HOME && path.resolve(process.env.DSH_HOME) !== path.join(home, ".dsh"))
    warnings.push("DSH_HOME override ignored. This plan only manages .dsh under the selected home.");
  if (module === "fast") await fast(context);
  else await docs(context);
  return { changes, warnings, guards };
}

async function cordis({ api, put }, row, source) {
  const rows = api.parsePatch(source, patch).rows;
  const entry = row.insert[0];
  let present = false;
  for (const item of rows) {
    object(item, patch);
    if (item.id === entry.id || item.name === entry.name) conflict(patch);
    if (!("insert" in item)) continue;
    if (!Array.isArray(item.insert)) conflict(patch);
    for (const existing of item.insert) {
      object(existing, patch);
      if (existing.id !== entry.id && existing.name?.replaceAll?.("\\", "/") !== entry.name) continue;
      if (present || !equal(item, row)) conflict(patch);
      present = true;
    }
  }
  if (present) return;
  const next = api.editPatchSource(source, patch, { kind: "insert", next: row });
  if (!equal(api.parsePatch(next, patch).rows, [row, ...rows])) conflict(patch);
  await put(patch, next);
}

async function fast(ctx) {
  const { api, home, host, asset, put, text, json, writeJson, warnings } = ctx;
  const tools = api.resolveToolsForHost(host, "default");
  const runtime = name => readFile(path.join(dist, name));
  const bridge = path.join(dist, "hook-bridge.mjs");
  const mcp = path.join(dist, "mcp-server.mjs");
  if (host === "dsh") {
    const source = (await text(patch)) || "[]\n";
    const { native, legacy } = api.classifyPatch(source, patch);
    if (legacy) conflict(patch);
    const row = native?.row ?? api.buildNativePatch("default");
    await asset(".dsh/agent-fast/dsh-plugin.mjs", await runtime("dsh-plugin.mjs"));
    await cordis(ctx, row, source);
    const file = ".dsh/AGENTS.md";
    const profile = row.insert[0].config.profile;
    await put(file, api.draftRules(file, await text(file)).render(api.resolveToolsForHost(host, profile)));
    warnings.push("Open a new DSH session to load changes under the selected home/.dsh.");
    return;
  }
  if (host === "antigravity") {
    await planProvider(ctx);
    const { version } = JSON.parse(await readFile(path.join(root, "agent-fast/package.json")));
    const { pluginJson, hooksJson, mcpConfig } = api.pluginDocuments(version, tools);
    for (const [name, doc] of Object.entries({
      "plugin.json": pluginJson, "hooks.json": hooksJson, "mcp_config.json": mcpConfig,
    })) await asset(plugin + name, JSON.stringify(doc, null, 2) + "\n");
    await asset(plugin + "rules/AGENTS.md", api.buildRoutingRulesMarkdown(host, tools) + "\n");
    for (const name of ["mcp-server.mjs", "hook-bridge.mjs"])
      await asset(plugin + "dist/" + name, await runtime(name));
    return;
  }
  if ((process.platform !== "win32" && dist.includes("\\")) || /["$`\r\n]/.test(dist) || (process.platform === "win32" && /[%!]/.test(dist)))
    throw new Error("Cannot safely quote Fast runtime path");
  await runtime("hook-bridge.mjs");
  if (host === "pi") {
    await runtime("agent-fast.mjs");
    const cli = path.join(dist, "agent-fast.mjs");
    await asset(".local/bin/agent-fast", api.buildPosixShimContent(cli), 0o755);
    if (process.platform === "win32") await asset(".local/bin/agent-fast.cmd", api.buildWindowsShimContent(cli));
    await asset(".pi/agent/skills/agent-fast/SKILL.md", api.buildRoutingRulesMarkdown(host, tools) + "\n");
    await asset(".pi/agent/extensions/agent-fast-snapshot.ts", api.buildPiSnapshotExtension(bridge));
    warnings.push("Ensure the selected home/.local/bin is on PATH.");
    return;
  }
  await runtime("mcp-server.mjs");
  const codex = host === "codex";
  const file = codex ? codexHooks : settings;
  const rules = codex ? ".codex/AGENTS.md" : ".claude/CLAUDE.md";
  const doc = await json(file);
  const command = codex ? api.buildCodexHookCommand(bridge) : api.buildClaudeHookCommand(bridge);
  const original = structuredClone(doc);
  const pos = api.editSessionStart(doc, file, host, command);
  if (pos.found && !equal(original, doc)) conflict(file);
  const group = doc.hooks.SessionStart[pos.groupIndex];
  const handler = (group.hooks ?? [group])[pos.hookIndex];
  if (codex) {
    if (("matcher" in group && group.matcher !== "") || !group.hooks || Object.keys(group).some(k => !["matcher", "hooks"].includes(k))
        || Object.keys(handler).some(k => !["type", "command", "timeout", "statusMessage"].includes(k)))
      conflict(file);
    const hooksJson = path.join(home, file);
    const draft = api.checkCodexDraft({ configToml: toml, hooksJson }, await text(toml), pos, false);
    if (draft.hasLegacy) conflict(toml);
    const trust = api.buildManagedHooksStateToml({
      hooksJsonPath: hooksJson, eventKey: "session_start", groupIndex: pos.groupIndex,
      hookIndex: pos.hookIndex, enabled: !draft.disabled, currentHash: templates({ home, host, handler }).digest,
    });
    if (draft.disabled) warnings.push("SessionStart remains disabled.");
    const block = api.buildCodexMcpToml(mcp, tools) + "\n\n" + trust;
    const next = api.applyMarkedBlockUpsert(draft.text, block, { style: "hash" });
    draft.validateDraft(next);
    if (draft.text.includes("# agent-fast:start") && next !== draft.text) conflict(toml);
    await put(toml, next);
  } else {
    const config = await json(".claude.json");
    if (!Object.hasOwn(config, "mcpServers")) config.mcpServers = {};
    const servers = object(config.mcpServers, ".claude.json");
    const desired = { type: "stdio", command: "node", args: [mcp, "--host", host, "--tools", tools.join(",")] };
    if ("agent-fast" in servers && !equal(servers["agent-fast"], desired)) conflict(".claude.json");
    servers["agent-fast"] = desired;
    await writeJson(".claude.json", config);
  }
  await writeJson(file, doc);
  await put(rules, api.applyMarkedBlockUpsert(await text(rules), api.buildRoutingRulesMarkdown(host, tools)));
}

// Parse complete TOML even on Python 3.9. Only append missing trust tables.
// Never replace an existing third-party hash or override an explicit disable.
function stopTrust(api, source, { keys, digest }, warnings) {
  const parse = value => {
    try { return api.parseToml(value, { integersAsBigInt: true }); } catch { conflict(toml); }
  };
  const doc = parse(source);
  if (!Object.hasOwn(doc, "hooks")) doc.hooks = Object.create(null);
  const hooks = object(doc.hooks, toml);
  if (!Object.hasOwn(hooks, "state")) hooks.state = Object.create(null);
  const states = object(hooks.state, toml);
  if (keys.some(key => states[key]?.enabled === false)) {
    warnings.push("Codex Stop remains disabled.");
    return source;
  }
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  let next = source;
  for (const key of keys) {
    if (Object.hasOwn(states, key)) {
      const state = object(states[key], toml);
      if (state.trusted_hash !== digest || ("enabled" in state && state.enabled !== true)) conflict(toml);
      continue;
    }
    states[key] = Object.assign(Object.create(null), { enabled: true, trusted_hash: digest });
    if (next && !next.endsWith("\n")) next += nl;
    next += [`[hooks.state.${JSON.stringify(key)}]`, "enabled = true", `trusted_hash = "${digest}"`, ""].join(nl);
  }
  if (!equal(doc, parse(next))) conflict(toml);
  return next;
}

async function docs(ctx) {
  const { home, host, api, text, json, asset, put, writeJson, warnings } = ctx;
  const request = { home, host };
  if (!["dsh", "zcode"].includes(host) && (process.platform === "win32" || host !== "codex")
      && /[&|<>^%!"'$;`()*?{}\[\]~#]/.test(home)) throw new Error("Cannot safely quote hook path");
  const script = name => readFile(path.join(root, "docs-harness/scripts", name));
  const hook = async name => asset(".docs-harness/hooks/" + name, await script(name), 0o755);
  await hook(stopScript);
  await hook(deliveryGateScript);
  if (host === "dsh") {
    await asset(".dsh/docs-harness/stop-hook-plugin.mjs", await script("dsh_root_cause_plugin.mjs"));
    await cordis(ctx, templates(request), (await text(patch)) || "[]\n");
    return;
  }
  if (host === "antigravity") {
    await hook("context_budget_hook.py");
    const file = ".gemini/config/hooks.json";
    const doc = await json(file);
    const { entries, rules } = templates(request);
    for (const [id, entry] of Object.entries(entries)) {
      if (doc[id]?.enabled === false) {
        warnings.push(id + " remains disabled.");
        continue;
      }
      if (id in doc && !equal(doc[id], entry)) conflict(file);
      doc[id] = entry;
    }
    await writeJson(file, doc);
    for (const [name, content] of Object.entries(rules)) {
      const file = ".gemini/config/rules/" + name;
      if (ctx.skipWorkflow && file === workflow) continue;
      await asset(file, content);
    }
    warnings.push("Optional agy-fast download and plugin management skipped.");
    return;
  }
  let paths = [{ claude: settings, codex: codexHooks, zcode: ".zcode/cli/config.json" }[host]];
  if (host === "qoder") {
    paths = [];
    for (const dir of [".qoder-cn", ".qoder"]) {
      const info = await stat(path.join(home, dir));
      if (info && !info.isDirectory()) conflict(dir);
      if (info || await ctx.get(dir + "/settings.json") !== null) paths.push(dir + "/settings.json");
    }
    if (!paths.length) paths.push(".qoder/settings.json");
  }
  for (const file of paths) {
    const doc = await json(file);
    if (!("hooks" in doc)) doc.hooks = {};
    const hooks = object(doc.hooks, file);
    let events = hooks;
    if (host === "zcode") {
      if (!("enabled" in hooks)) hooks.enabled = true;
      if (typeof hooks.enabled !== "boolean") conflict(file);
      if (!hooks.enabled) warnings.push("ZCode hooks remain disabled.");
      if (!("events" in hooks)) hooks.events = {};
      events = object(hooks.events, file);
    }
    if (!("Stop" in events)) events.Stop = [];
    const groups = events.Stop;
    if (!Array.isArray(groups)) conflict(file);
    if (host === "codex") {
      if (!("PreToolUse" in events)) events.PreToolUse = [];
      const preGroups = events.PreToolUse;
      if (!Array.isArray(preGroups)) conflict(file);
      const result = templates({ ...request, groups, pre_groups: preGroups });
      if (result.index === groups.length) groups.push({ matcher: "", hooks: [result.handler] });
      if (result.pre.index === preGroups.length) preGroups.push({ matcher: result.pre.matcher, hooks: [result.pre.handler] });
      let nextToml = stopTrust(api, await text(toml), result, warnings);
      nextToml = stopTrust(api, nextToml, result.pre, warnings);
      await put(toml, nextToml);
    } else {
      const desired = templates(request);
      const mergeEvent = (eventGroups, targetGroup) => {
        let found = false;
        for (const group of eventGroups) {
          if (!Array.isArray(group?.hooks)) conflict(file);
          for (const handler of group.hooks) {
            object(handler, file);
            if (!/plan_root_cause_(?:stop_)?hook\.py|plan-root-cause-challenge/.test(JSON.stringify(handler))) continue;
            if (found || !equal(handler, targetGroup.hooks[0])) conflict(file);
            found = true;
          }
        }
        if (!found) eventGroups.push(targetGroup);
      };
      mergeEvent(groups, { hooks: desired.hooks });
      if (desired.preToolUse) {
        if (!("PreToolUse" in events)) events.PreToolUse = [];
        if (!Array.isArray(events.PreToolUse)) conflict(file);
        mergeEvent(events.PreToolUse, desired.preToolUse);
      }
    }
    await writeJson(file, doc);
  }
}
