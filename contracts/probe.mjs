import "./draft.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { extractDshTurnPayload } from "../packages/docs-harness/scripts/dsh_root_cause_plugin.mjs";

const { spec, cases, identities, doc } = JSON.parse(readFileSync(0, "utf8"));
const src = new URL("../packages/agent-fast/src/", import.meta.url);
// Fast uses emitted .js extensions internally. Resolve only its local source imports.
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(src.href) && name.startsWith(".") && name.endsWith(".js")) {
      return next(name.slice(0, -3) + ".ts", context);
    }
    return next(name, context);
  },
});
const fast = path => import(new URL(path + ".ts", src));
const { ALL_TOOLS } = await fast("core/budget");
const { buildRoutingRulesMarkdown } = await fast("adapters/fs-helpers");
assert.deepEqual([...ALL_TOOLS].sort(), Object.keys(spec.tools).sort());
for (const mode of ["native", "mcp"]) {
  const prefix = spec.prefixes[mode === "native" ? "native" : "dshMcp"];
  const rules = buildRoutingRulesMarkdown("dsh", ALL_TOOLS, undefined, mode);
  for (const tool of ALL_TOOLS) assert.ok(rules.includes("`" + prefix + tool + "`"), tool);
}
for (const [name, flag] of Object.entries(cases)) {
  const events = [{ type: "tool/call", data: { name, arguments: spec.probeArgs } }];
  const { turn_summary } = extractDshTurnPayload({ session: { events } });
  assert.deepEqual(Object.keys(turn_summary).filter(k => turn_summary[k]), flag ? [flag] : [], name);
}

const snapshot = await fast("engine/utils/snapshot");
assert.equal(snapshot.ANTIGRAVITY_RULE_FILE_MAX_BYTES, spec.ruleFileMaxBytes);
for (const delta of [-1, 0, 1]) {
  const size = spec.ruleFileMaxBytes + delta;
  const files = await snapshot.detectOversizedWorkspaceRuleFiles(String(size), { scanTimeoutMs: 5000 });
  assert.deepEqual(files.map(f => f.bytes), delta > 0 ? [size] : []);
}

const { detectWorktreeIdentity } = await fast("core/worktree-cache");
for (const [cwd, expected] of Object.entries(identities)) {
  const id = await detectWorktreeIdentity(cwd, process.env, 5000);
  for (const [scope, field] of Object.entries(spec.workspace)) assert.equal(id[field], expected[scope]);
  assert.equal(id.isLinkedWorktree, expected.private !== expected.shared);
}

const { editSessionStart } = await fast("adapters/session-start");
const original = structuredClone(doc);
const command = 'node "/fixture/hook-bridge.mjs" session-start --host codex --tag agent-fast-codex-session-start';
editSessionStart(doc, spec.codex.file, "codex", command);
assert.equal(doc.hooks.SessionStart[0].hooks[0].command, command);
assert.deepEqual(doc.hooks.Stop, original.hooks.Stop);
assert.deepEqual(doc.hooks.PreToolUse, original.hooks.PreToolUse);
assert.equal(editSessionStart(doc, spec.codex.file, "codex").found, true);
assert.deepEqual(doc.hooks, { ...original.hooks, SessionStart: [] });

// Check the plugin/server keys used to form Antigravity transcript names.
const adapter = readFileSync(new URL("adapters/antigravity.ts", src), "utf8");
const [, plugin] = adapter.match(/const pluginJson = {\s*name: "([^"]+)"/);
const [, server] = adapter.match(/mcpServers: {\s*(\w+):/);
assert.equal(spec.prefixes.antigravity, `mcp_${plugin}_${server}_`);
