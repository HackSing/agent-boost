import { isDeepStrictEqual } from "node:util";
import { parse, type TomlTable } from "smol-toml";
import { resolveToolsForHost } from "../core/budget.js";
import { codexHookStateKeys, normalizeSourcePathForCompare, parseHooksState } from "./codex-hook-trust.js";
import { applyMarkedBlockRemoval, hasMarkedBlock, readTextFileSafe } from "./fs-helpers.js";
import type { editSessionStart } from "./session-start.js";

function table(value: unknown): TomlTable {
  return value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)
    ? value as TomlTable : {};
}

function parseConfig(text: string, file: string) {
  try {
    return parse(text, { integersAsBigInt: true });
  } catch {
    // Parser diagnostics can contain lines with API credentials.
    throw new Error(`${file}: invalid TOML (malformed MCP, hooks or other configuration); refusing changes`);
  }
}

// The marked tables must be independent of surrounding TOML. Moving them
// to EOF must not change the meaning of a multiline string or trailing keys.
function inspectConfig(text: string, file: string) {
  const doc = parseConfig(text, file);
  for (const [name, value] of Object.entries({
    mcp_servers: doc.mcp_servers, hooks: doc.hooks, "hooks.state": table(doc.hooks).state,
  })) {
    if (value !== undefined && table(value) !== value) {
      throw new Error(`${file}: expected a TOML table at ${name}`);
    }
  }
  const outside = applyMarkedBlockRemoval(text, { style: "hash" }).text;
  const start = text.indexOf("# agent-fast:start");
  const managed = start < 0 ? "" : text.slice(start, text.indexOf("# agent-fast:end"));
  const foreign = managed ? parseConfig(outside, file) : doc;
  if (Object.hasOwn(table(foreign.mcp_servers), "agent-fast")) {
    throw new Error(`${file}: unmanaged mcp_servers.agent-fast`);
  }
  if (managed && !isDeepStrictEqual(doc, parseConfig(outside + "\n" + managed, file))) {
    throw new Error(`${file}: ambiguous TOML around agent-fast markers`);
  }
  return { outside, managed, foreign };
}

// Only edit our generated tables. Ambiguous TOML or externally indexed state
// must be resolved by the user before changing the hooks.json layout.
export async function checkCodexConfig(
  paths: { configToml: string; hooksJson: string; agentsMd: string },
  position: ReturnType<typeof editSessionStart>,
  removing: boolean,
) {
  await hasMarkedBlock(paths.agentsMd);
  const file = paths.configToml;
  await hasMarkedBlock(file, { style: "hash" });
  const text = (await readTextFileSafe(file)) ?? "";
  return checkCodexDraft(paths, text, position, removing);
}

export function checkCodexDraft(
  paths: { configToml: string; hooksJson: string },
  text: string,
  position: ReturnType<typeof editSessionStart>,
  removing: boolean,
) {
  const file = paths.configToml;
  const { outside, managed, foreign } = inspectConfig(text, file);
  const { groupIndex, hookIndex, removesGroup, found } = position;
  const keys = codexHookStateKeys(paths.hooksJson, "session_start", groupIndex, hookIndex);
  const conflict = (reason: string): never => {
    throw new Error(`${file}: ${reason}; refusing to change Codex configuration`);
  };

  const block = parseConfig(managed, file);
  const owned = Object.entries(table(table(block.hooks).state)).map(([key, value]) => {
    const state = table(value);
    return { key, enabled: state.enabled, trustedHash: state.trusted_hash };
  });
  if (managed) {
    const lines = managed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines[1] !== "[mcp_servers.agent-fast]" || lines[2] !== 'command = "node"'
      || !lines[3]?.startsWith("args = [") || lines.length !== 4 + owned.length * 3) {
      conflict("unexpected content inside agent-fast markers");
    }
    let args: unknown;
    try {
      args = JSON.parse(lines[3]!.slice("args = ".length));
    } catch {
      conflict("invalid MCP arguments inside agent-fast markers");
    }
    const profiles = ["default", "minimal", "readonly", "full"] as const;
    if (!Array.isArray(args) || args.length !== 5 || typeof args[0] !== "string"
      || !/[\\/]mcp-server\.mjs$/.test(args[0]) || args[1] !== "--host" || args[2] !== "codex"
      || args[3] !== "--tools" || !profiles.some(profile => args[4] === resolveToolsForHost("codex", profile).join(","))) {
      conflict("unexpected MCP arguments inside agent-fast markers");
    }
    const slots = new Set(owned.map(entry => entry.key.slice(entry.key.lastIndexOf(":session_start:"))));
    if (slots.size > 1) {
      conflict("ambiguous managed hooks.state indexes");
    }
    owned.forEach((entry, i) => {
      const index = 4 + 3 * i;
      const suffix = /:session_start:(\d+):(\d+)$/.exec(entry.key);
      if (!suffix || !codexHookStateKeys(paths.hooksJson, "session_start", +suffix[1]!, +suffix[2]!).includes(entry.key)
        || typeof entry.enabled !== "boolean" || typeof entry.trustedHash !== "string"
        || !lines[index]?.startsWith("[hooks.state.") || !/^enabled\s*=\s*(true|false)$/.test(lines[index + 1]!)
        || !/^trusted_hash\s*=\s*"sha256:[a-f0-9]{64}"$/i.test(lines[index + 2]!)) {
        conflict("unexpected hooks.state inside agent-fast markers");
      }
    });
  }

  // Do not shift a third-party handler into or out of an indexed state.
  const states = table(table(foreign.hooks).state);
  const legacy = new Set<string>();
  for (const [key, value] of Object.entries(states)) {
    const entry = table(value);
    const suffix = /:session_start:(\d+):(\d+)$/.exec(key);
    if (!suffix) continue;
    const source = key.slice(0, suffix.index);
    if (normalizeSourcePathForCompare(source) !== normalizeSourcePathForCompare(paths.hooksJson)) continue;
    const group = Number(suffix[1]);
    const handler = Number(suffix[2]);
    if (group === groupIndex && handler === hookIndex && (!removing || found)) {
      // Earlier releases left enabled hash-only records at the unused append slot.
      if (!parseHooksState(outside).some(state => state.key === key)) conflict("unsupported indexed hooks.state syntax");
      if (found || entry.enabled !== true || Object.keys(entry).length !== 2 ||
          typeof entry.trusted_hash !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(entry.trusted_hash)) {
        conflict(`unmanaged or disabled hooks.state at ${key}`);
      }
      legacy.add(key);
    }
    if (removing && found && (removesGroup ? group >= groupIndex : group === groupIndex && handler >= hookIndex)) {
      conflict(`removing SessionStart would risk shifting hooks.state at ${key}`);
    }
  }
  const disabled = owned.some(entry => entry.enabled === false);
  if (disabled && !found && !removing) conflict("disabled state without a matching managed handler");
  // Native and slash keys on Windows represent one preference. A disable
  // on either takes precedence, but conflicting hashes require a new probe.
  const prior = owned.find(entry => keys.includes(entry.key));
  const priorHash = typeof prior?.trustedHash === "string" &&
    owned.every(entry => entry.trustedHash === prior.trustedHash) ? prior.trustedHash : undefined;
  function validateDraft(draft: string, removed: string[] = []) {
    const next = inspectConfig(draft, file);
    // Reconstruct the only permitted change outside the markers: removing
    // an exact enabled hash-only legacy record at an unused append slot.
    if (!isDeepStrictEqual(new Set(removed), legacy)) conflict("ambiguous legacy hooks.state");
    const restored = removed.map(key =>
      `[hooks.state.${JSON.stringify(key)}]\nenabled = true\ntrusted_hash = "${table(states[key]).trusted_hash}"`
    ).join("\n");
    if (!isDeepStrictEqual(foreign, parseConfig(next.outside + "\n" + restored, file))) {
      conflict("unexpected change to third-party TOML");
    }
  }
  return { text, disabled, priorHash, hasLegacy: legacy.size > 0, validateDraft };
}
