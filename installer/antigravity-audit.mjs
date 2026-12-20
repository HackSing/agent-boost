import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

// Reviewed Agent Fast 0.1.1 output from adapters/antigravity.ts and fs-helpers.ts.
// Pin the complete documents (including formatting) independently of planning
// code. Re-review the actual documents before changing these SHA-256 values.
export const isPreviousRouting = digest => [
  "2193b72d38ef90cc911aaa200d67bceae1ffd03553c800be9b9be6e04034ac3e",
  "c905ce857540bdeec9b0d26f21e554f19bfed695a9d393b3e766bf9091e3c701",
].includes(digest);
const documents = {
  "plugin.json": "d00cb2fcd0fee9b1aef2323215fb18f4dc160deea57f422557951dbdfbabffe1",
  // Only agent-fast-snapshot SessionStart, timeout 5, exact node -e launcher.
  "hooks.json": "9174c9d9ba3c837f7305e07ba4e97157300c748f74eea44254fb56f8360a5215",
  "rules/AGENTS.md": "0a373c2aaf32f19bc992796f179066e1a5d2d312baad908f955f526966063ee4",
};
const tools = ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"];
const expectedMcp = Buffer.from(JSON.stringify({
  mcpServers: {
    fast: {
      command: "node",
      args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs", "--host", "antigravity", "--tools", tools.join(",")],
      tools: Object.fromEntries(tools.map(name => [name, { eager: true }])),
    },
  },
}, null, 2) + "\n");
const runtimes = ["mcp-server.mjs", "hook-bridge.mjs"];
const required = [...Object.keys(documents), "mcp_config.json", ...runtimes.map(name => "dist/" + name)];

function reject(reason) {
  return { ok: false, errors: [reason], warnings: [] };
}

/**
 * await auditAgentFastPlugin({ files, distDir }) before activation.
 * Supply a complete, stable Map<relative POSIX path, Buffer> of the final
 * plugin, including unchanged files. The caller must reject links, special
 * entries, duplicate paths and unexpected directories before making the Map,
 * and ensure the same snapshot is committed. Only the unified default profile
 * is allowed. Keep personal settings outside the plugin in host config.
 *
 * distDir must be a separate trusted absolute local build with trusted parents.
 * This checks equality, not build provenance, PATH or hook environment safety.
 * Never load candidate code or use candidate paths to access the filesystem.
 */
export async function auditAgentFastPlugin(input) {
  try {
    const { files, distDir } = input;
    if (!(files instanceof Map)) return reject("Expected a plugin file map.");
    if (!path.isAbsolute(distDir) || !(await lstat(path.resolve(distDir))).isDirectory())
      return reject("Expected a trusted Fast dist directory.");
    const trusted = new Map();
    for (const name of runtimes) {
      const source = path.join(distDir, name);
      const info = await lstat(source);
      if (!info.isFile() || info.nlink !== 1 || !info.size)
        return reject("Invalid trusted build file " + name);
      trusted.set(name, await readFile(source));
    }

    // Compare the entire candidate synchronously after the last filesystem read.
    for (const name of required) {
      const bytes = files.get(name);
      if (!Buffer.isBuffer(bytes) || !bytes.length) return reject("Missing or invalid " + name);
    }
    if (files.size !== required.length) return reject("Unexpected plugin file or path.");

    for (const [name, digest] of Object.entries(documents)) {
      const actual = createHash("sha256").update(files.get(name)).digest("hex");
      // Only an authenticated rollback may re-deploy a prior reviewed rule.
      if (name === "rules/AGENTS.md" && input.restorePrevious === true && isPreviousRouting(actual)) continue;
      if (actual !== digest)
        return reject("Unapproved content in " + name);
    }
    if (!expectedMcp.equals(files.get("mcp_config.json")))
      return reject("Unapproved MCP command, arguments, tools or configuration.");

    for (const [name, bytes] of trusted) {
      if (!bytes.equals(files.get("dist/" + name)))
        return reject("Trusted build mismatch for " + name);
    }
    return { ok: true, errors: [], warnings: [] };
  } catch {
    return reject("Cannot verify plugin or read trusted Fast build.");
  }
}
