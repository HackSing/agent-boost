import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { buildSync } from "esbuild";

const cli = path.resolve("dist/agent-fast.mjs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", timeout: 15000, ...options });
}

test("CLI starts and explicitly reports unavailable DSH zstd", (t) => {
  const env = { ...process.env, DSH_HOME: fixture(t) };
  assert.equal(run(process.execPath, [cli, "--version"], { env }).trim(), pkg.version);
  const result = run(process.execPath, [cli, "doctor", "--dsh-usage", "--json"], { env });
  assert.equal(JSON.parse(result).warnings.some(w => /zstd.*unavailable/.test(w)),
    typeof zlib.zstdDecompressSync !== "function");
});

test("MCP entry points initialize, list and outline through npm-style links", (t) => {
  const cwd = fixture(t);
  fs.writeFileSync(path.join(cwd, "example.js"), "export function sampleOutline() {}\n");
  const input = [
    { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "quick_outline", arguments: { cwd, paths: ["example.js"] } } },
  ].map(msg => JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n").join("");
  const installed = process.env.AGENT_FAST_TEST_INSTALL;
  const dist = installed ? path.join(installed, "node_modules/agent-fast/dist") : path.resolve("dist");
  const mcp = path.join(dist, "mcp-server.mjs");
  const entries = [[process.execPath, [mcp]]];
  if (process.platform !== "win32") {
    for (const [bin, target] of Object.entries(pkg.bin)) {
      const link = installed ? path.join(installed, "node_modules/.bin", bin) : path.join(cwd, bin);
      if (!installed) fs.symlinkSync(path.resolve(target), link);
      entries.push([link, bin === "agent-fast" ? ["mcp"] : []]);
    }
  }
  for (const [command, args] of entries) {
    const options = { cwd, env: { ...process.env, HOME: cwd } };
    assert.equal(run(command, [...args, "--version"], options).trim(), pkg.version);
    assert.match(run(command, [...args, "--help"], options), /agent-fast MCP/);
    const responses = run(command, [...args, "--profile", "readonly"], { ...options, input })
      .trim().split("\n").map(line => JSON.parse(line));
    const result = id => responses.find(r => r.id === id)?.result;
    assert.deepEqual(result(1).serverInfo, { name: pkg.name, version: pkg.version });
    assert.ok(result(2).tools.some(tool => tool.name === "quick_outline"));
    assert.match(result(3).content[0].text, /sampleOutline/);
  }
});

test("snapshot hot and cold results agree across hosts and Orca IDs, reject v1 and new files", t => {
  const home = fixture(t);
  const cwd = path.join(home, "repo");
  const cache = path.join(home, "cache");
  fs.mkdirSync(cwd);
  const env = { ...process.env, HOME: home, AGENT_FAST_CACHE_DIR: cache,
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: path.join(home, "hooks") };
  const git = (...args) => run("git", args, { cwd, env });
  git("init", "-q");
  fs.writeFileSync(path.join(cwd, "GEMINI.md"), "x".repeat(50000));
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  const snapshot = (host, id, ...args) => JSON.parse(run(process.execPath,
    [cli, "snapshot", "--host", host, "--json", ...args], { cwd, env: { ...env, ORCA_WORKTREE_ID: id } }));
  for (const host of ["dsh", "antigravity", "generic", "orca", "claude", "codex", "pi"]) {
    for (const id of ["one", "two", ""]) {
      const cold = snapshot(host, id);
      assert.equal(cold.cacheHit, false);
      assert.equal(cold.markdown.includes("rule-limit"), host === "antigravity");
      assert.equal(cold.markdown.includes("orca-worktree="), Boolean(id));
      if (id) assert.ok(cold.markdown.includes("orca-worktree=" + id));
      assert.equal(cold.markdown, snapshot(host, id, "--no-cache").markdown);
      const hot = snapshot(host, id);
      assert.equal(hot.cacheHit, true);
      assert.equal(hot.markdown, cold.markdown);
    }
  }
  const files = fs.readdirSync(cache);
  assert.equal(files.length, 21);
  const file = path.join(cache, files[0]);
  const record = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...record, version: 1, markdown: "stale" }));
  assert.equal(snapshot(record.host, record.orcaWorktreeId ?? "").cacheHit, false);
  fs.writeFileSync(path.join(cwd, "new.ts"), "");
  assert.equal(snapshot(record.host, record.orcaWorktreeId ?? "").cacheHit, false);
});

test("spill quotas are per engine, preferences and flags honor explicit overrides", t => {
  const home = fixture(t);
  const script = path.join(home, "write.mjs");
  buildSync({ stdin: { resolveDir: process.cwd(), contents: `
    import { writeSpillFile } from "./src/engine/utils/spill.ts";
    import { readSavedEditsFormatSync } from "./src/engine/utils/host-compat.ts";
    const files = Array.from({ length: Number(process.argv[2]) }, () =>
      writeSpillFile({ tool: "batch_search", rawContent: "example" })?.filePath);
    console.log(JSON.stringify({ files, mode: readSavedEditsFormatSync() }));
  ` }, bundle: true, platform: "node", format: "esm", outfile: script });
  const legacy = path.join(home, ".gemini/cache/agy-fast");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "config.json"), '{"spill":false,"editsFormat":"array"}');
  const write = (n, env = {}) => JSON.parse(run(process.execPath, [script, String(n)], {
    env: { HOME: home, USERPROFILE: home, GEMINI_HOME: path.join(home, ".gemini"), ...env },
  }));
  const first = write(1);
  assert.equal(first.mode, undefined);
  const dir = path.join(home, ".cache/agent-fast/spills");
  assert.equal(path.dirname(first.files[0]), dir);
  write(23);
  assert.equal(fs.readdirSync(dir).length, 21);
  assert.equal(fs.readFileSync(first.files[0], "utf8"), "example");
  const old = { AGY_FAST_CACHE_DIR: legacy };
  assert.deepEqual(write(1, old), { files: [null], mode: "array" });
  assert.equal(write(1, { AGY_FAST_SPILL: "off" }).files[0], null);
  const custom = path.join(home, "custom");
  const overrides = { ...old, AGENT_FAST_CACHE_DIR: custom, AGY_FAST_SPILL: "off", AGENT_FAST_SPILL: "on" };
  assert.equal(path.dirname(write(1, overrides).files[0]), path.join(custom, "spills"));
  assert.deepEqual(fs.readdirSync(legacy), ["config.json"]);
});
