#!/usr/bin/env node
import { build } from "esbuild";
import { copyFileSync, chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
mkdirSync(distDir, { recursive: true });

copyFileSync(path.join(rootDir, "scripts/fast_stats.py"), path.join(distDir, "fast_stats.py"));

const shared = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: false,
  sourcemap: false,
  logLevel: "info",
};

const entries = [
  {
    in: path.join(rootDir, "src", "cli", "index.ts"),
    out: path.join(distDir, "agent-fast.mjs"),
    // Bundled yaml uses CommonJS to load Node's process and buffer modules.
    banner: "#!/usr/bin/env node\nimport { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);",
    exec: true,
  },
  {
    in: path.join(rootDir, "src", "transports", "mcp-bin.ts"),
    out: path.join(distDir, "mcp-server.mjs"),
    banner: "#!/usr/bin/env node\n// agent-fast MCP stdio & direct CLI server (zero-dependency bundled ESM)",
    exec: true,
  },
  {
    in: path.join(rootDir, "src", "transports", "hook-entry.ts"),
    out: path.join(distDir, "hook-bridge.mjs"),
    banner: "#!/usr/bin/env node\n// agent-fast unified Hook protocol translator (zero-dependency bundled ESM)",
    exec: true,
  },
  {
    in: path.join(rootDir, "src", "dsh-plugin", "index.ts"),
    out: path.join(distDir, "dsh-plugin.mjs"),
    banner: "// agent-fast native DSH Cordis plugin (zero-dependency bundled ESM, node builtins only)",
    exec: false,
  },
  {
    in: path.join(rootDir, "src", "pi.ts"),
    out: path.join(distDir, "agent-fast-daily.mjs"),
    banner: "// Managed by agent-fast: Pi native daily extension",
    exec: false,
  },
];

for (const entry of entries) {
  await build({
    ...shared,
    entryPoints: [entry.in],
    outfile: entry.out,
    banner: { js: entry.banner },
  });
  if (entry.exec && process.platform !== "win32") {
    chmodSync(entry.out, 0o755);
  }
}

// Keep development tooling outside the published dist/*.mjs surface.
await build({
  ...shared,
  entryPoints: [path.join(rootDir, "src/adapters/planning.ts")],
  outfile: path.join(distDir, "planning/index.mjs"),
  banner: { js: entries[0].banner },
});
