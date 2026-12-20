import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auditAgentFastPlugin } from "../antigravity-audit.mjs";
import { pluginDocuments, resolveToolsForHost, buildRoutingRulesMarkdown }
  from "../../packages/agent-fast/dist/planning/index.mjs";

const distDir = fileURLToPath(new URL("../../packages/agent-fast/dist/", import.meta.url));
const { version } = JSON.parse(await readFile(new URL("../../packages/agent-fast/package.json", import.meta.url)));
const tools = resolveToolsForHost("antigravity", "default");
const { pluginJson, mcpConfig, hooksJson } = pluginDocuments(version, tools);
const json = doc => Buffer.from(JSON.stringify(doc, null, 2) + "\n");
const files = new Map([
  ["plugin.json", json(pluginJson)],
  ["mcp_config.json", json(mcpConfig)],
  ["hooks.json", json(hooksJson)],
  ["rules/AGENTS.md", Buffer.from(buildRoutingRulesMarkdown("antigravity", tools) + "\n")],
  ["dist/mcp-server.mjs", await readFile(path.join(distDir, "mcp-server.mjs"))],
  ["dist/hook-bridge.mjs", await readFile(path.join(distDir, "hook-bridge.mjs"))],
]);

async function denied(input) {
  const result = await auditAgentFastPlugin(input);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_MARKER/);
  assert.ok(!JSON.stringify(result).includes(distDir));
}

test("accepts real default plugin including the sensitive filename filter", async () => {
  assert.ok(files.get("dist/mcp-server.mjs").includes(".npmrc"));
  assert.deepEqual(await auditAgentFastPlugin({ files, distDir }), { ok: true, errors: [], warnings: [] });
});

test("requires exactly six complete binary entries and redacts failures", async () => {
  for (const input of [undefined, null, {}, { files: {}, distDir }, { files }, { files, distDir: "." },
    { get files() { throw new Error("PRIVATE_MARKER"); } }]) await denied(input);
  for (const [name, bytes] of files) {
    const copy = new Map(files);
    copy.delete(name);
    await denied({ files: copy, distDir });
    for (const value of [bytes.toString(), Buffer.alloc(0), Buffer.concat([bytes, Buffer.from("PRIVATE_MARKER")])])
      await denied({ files: copy.set(name, value), distDir });
  }
  for (const key of ["../PRIVATE_MARKER", "/PRIVATE_MARKER", "dist\\PRIVATE_MARKER", "rules/./AGENTS.md",
    "dist/extra.mjs", "plugin.json\0", ".npmrc", "__proto__"])
    await denied({ files: new Map(files).set(key, Buffer.from("PRIVATE_MARKER")), distDir });
});

test("rejects changed identity, duplicate keys and unapproved hooks", async () => {
  for (const patch of [{ name: "agy-fast" }, { version: "0.1.0" }, { extra: true }])
    await denied({ files: new Map(files).set("plugin.json", json({ ...pluginJson, ...patch })), distDir });
  const duplicate = files.get("plugin.json").toString().replace("{", '{"name":"PRIVATE_MARKER",');
  await denied({ files: new Map(files).set("plugin.json", Buffer.from(duplicate)), distDir });
  for (const mutate of [
    list => list.push(list[0]),
    list => list[0].command += " PRIVATE_MARKER",
    list => list[0].timeout++,
  ]) {
    const doc = structuredClone(hooksJson);
    mutate(doc["agent-fast-snapshot"].SessionStart);
    await denied({ files: new Map(files).set("hooks.json", json(doc)), distDir });
  }
});

test("binds the exact MCP launch and eager tool set", async () => {
  for (const mutate of [
    server => server.command = "sh",
    server => server.args.push("--require", "PRIVATE_MARKER"),
    server => server.args[0] = "${PLUGIN_ROOT}/../PRIVATE_MARKER",
    server => server.args[2] = "codex",
    server => server.args[4] += ",PRIVATE_MARKER",
    server => server.env = { NODE_OPTIONS: "PRIVATE_MARKER" },
    server => delete server.tools.run_checks,
    server => server.tools.run_checks.eager = false,
    server => server.tools.PRIVATE_MARKER = { eager: true },
    (server, all) => all.extra = server,
  ]) {
    const doc = structuredClone(mcpConfig);
    mutate(doc.mcpServers.fast, doc.mcpServers);
    await denied({ files: new Map(files).set("mcp_config.json", json(doc)), distDir });
  }
});

test("rejects missing, altered and linked build evidence", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "PRIVATE_MARKER-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const check = () => denied({ files, distDir: dir });
  await check();
  const server = path.join(dir, "mcp-server.mjs");
  await copyFile(path.join(distDir, "mcp-server.mjs"), server);
  await check();
  const bridge = path.join(dir, "hook-bridge.mjs");
  await writeFile(bridge, "PRIVATE_MARKER");
  await check();
  if (process.platform !== "win32") {
    await rm(bridge);
    await symlink(path.join(distDir, "hook-bridge.mjs"), bridge);
    await check();
  }
});
