import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, symlink, chmod } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { parseJson, planInstall } from "../planner.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "规划 home "));
  t.after(() => rm(home, { force: true, recursive: true }));
  const files = new Map();
  const plan = (host, module) => planInstall({ home, host, module, readFile: async p => files.get(p) ?? null });
  async function replay(host, module) {
    const { changes } = await plan(host, module);
    for (const c of changes) {
      assert.equal(c.module, module);
      assert(!isAbsolute(c.path) && !c.path.split("/").includes(".."));
      assert.deepEqual(c.before, files.get(c.path) ?? null);
      assert(Buffer.isBuffer(c.after));
      files.set(c.path, c.after);
    }
    return changes;
  }
  return { home, files, plan, replay };
}

for (const host of ["claude", "codex", "dsh", "antigravity", "pi", "qoder", "zcode"]) {
  const modules = host === "pi" ? ["fast"] : ["qoder", "zcode"].includes(host) ? ["docs"] : ["fast", "docs"];
  for (const order of modules.length === 1 ? [modules] : [modules, [...modules].reverse()]) {
    test(host + " " + order.join(" then "), async t => {
      const { home, files, replay } = await fixture(t);
      for (const mod of order) assert((await replay(host, mod)).length > 0);
      for (const mod of order) assert.deepEqual(await replay(host, mod), []);
      assert.deepEqual(await readdir(home), []);
      if (host === "dsh") {
        const patch = JSON.parse(files.get(".dsh/cordis.patch.yml"));
        const entries = patch.flatMap(row => row.insert);
        assert.equal(entries.find(e => e.id === "agent-fast-dsh").config.profile, "default");
        assert.equal(entries.find(e => e.id === "docs-harness-stop-hook").config.hookScript,
          home.replaceAll("\\", "/") + "/.docs-harness/hooks/plan_root_cause_hook.py");
      }
      if (host === "pi") assert.match(String(files.get(".local/bin/agent-fast")), /dist\/agent-fast.mjs/);
      if (host === "claude") {
        const { hooks } = JSON.parse(files.get(".claude/settings.json"));
        assert.equal(hooks.Stop.length, 1);
        assert.equal(hooks.SessionStart.length, 1);
      }
      if (host === "antigravity") {
        files.delete(".gemini/config/plugins/agent-fast/hooks.json");
        assert.equal((await replay(host, "fast")).length, 1);
      }
    });
  }
}

test("Codex indexes, offline digests and explicit disables survive replay", async t => {
  const { home, files, replay } = await fixture(t);
  const path = ".codex/hooks.json";
  const config = ".codex/config.toml";
  const other = [{ hooks: [{ type: "command", command: "never-execute" }] }];
  files.set(path, Buffer.from(JSON.stringify({ hooks: { Stop: other, SessionStart: other } })));
  files.set(config, Buffer.from('# keep\nmodel = "third-party"\n'));
  await replay("codex", "fast");
  await replay("codex", "docs");
  const { hooks } = JSON.parse(files.get(path));
  const source = String(files.get(config));
  assert(source.startsWith('# keep\nmodel = "third-party"\n'));
  for (const [event, label] of [["SessionStart", "session_start"], ["Stop", "stop"]]) {
    assert.deepEqual(hooks[event][0], other[0]);
    const { command, statusMessage, timeout, type } = hooks[event][1].hooks[0];
    const identity = { event_name: label, hooks: [{ async: false, command, statusMessage, timeout, type }] };
    const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    assert(source.includes(home.replaceAll("\\", "/") + "/" + path + ":" + label + ":1:0"));
    assert(source.includes("sha256:" + digest));
  }
  files.set(config, Buffer.from(source.replaceAll("enabled = true", "enabled = false")));
  for (const mod of ["fast", "docs"]) assert.deepEqual(await replay("codex", mod), []);
  files.delete(".docs-harness/hooks/plan_root_cause_hook.py");
  assert.equal((await replay("codex", "docs")).length, 1);
});

test("preserve third party YAML, native profile and disabled hooks", async t => {
  const { files, replay } = await fixture(t);
  const patch = ".dsh/cordis.patch.yml";
  const original = "# kept\n- insert:\n    - id: sample\n      name: './other'\n";
  files.set(patch, Buffer.from(original));
  await replay("dsh", "fast");
  files.set(patch, Buffer.from(String(files.get(patch)).replace("profile: default", "profile: readonly")));
  await replay("dsh", "docs");
  await replay("dsh", "fast");
  const result = String(files.get(patch));
  assert(result.includes("# kept") && result.includes("profile: readonly") && result.includes("name: './other'"));
  const zcode = ".zcode/cli/config.json";
  files.set(zcode, Buffer.from('{"hooks":{"enabled":false}}'));
  await replay("zcode", "docs");
  assert.equal(JSON.parse(files.get(zcode)).hooks.enabled, false);
  const gemini = ".gemini/config/hooks.json";
  files.set(gemini, Buffer.from('{"plan-root-cause-challenge":{"enabled":false}}'));
  await replay("antigravity", "docs");
  assert.deepEqual(JSON.parse(files.get(gemini))["plan-root-cause-challenge"], { enabled: false });
});

test("reject unsupported pairs, invalid documents, duplicate keys and edited assets", async t => {
  const { files, plan } = await fixture(t);
  for (const pair of [["pi","docs"],["qoder","fast"],["zcode","fast"],["orca","fast"],["codex","both"]])
    await assert.rejects(plan(...pair), /Unsupported/);
  for (const [host, path, data] of [
    ["codex", ".codex/config.toml", "[bad"],
    ["claude", ".claude/settings.json", '{"hooks":42}'],
    ["claude", ".claude/settings.json", '{"x":1,"\\u0078":2}'],
    ["claude", ".claude/settings.json", '{"token":"secret"'],
    ["dsh", ".dsh/cordis.patch.yml", "broken: ["],
  ]) {
    files.set(path, Buffer.from(data));
    for (const mod of ["fast","docs"]) await assert.rejects(plan(host, mod), e => !String(e).includes("secret"));
  }
  files.set(".docs-harness/hooks/plan_root_cause_hook.py", Buffer.from("changed"));
  await assert.rejects(plan("qoder", "docs"), /conflicting/);
});

test("read-only disk preview never creates scripts or follows symlinks", async t => {
  const { home } = await fixture(t);
  const dir = join(home, ".qoder-cn");
  await mkdir(dir);
  const file = join(dir, "settings.json");
  await writeFile(file, '{"keep":true}');
  await chmod(dir, 0o555);
  try {
    const { changes } = await planInstall({ home, host: "qoder", module: "docs", apply: true });
    assert(JSON.parse(changes.find(c => c.path === ".qoder-cn/settings.json").after).keep);
    assert.equal(await readFile(file, "utf8"), '{"keep":true}');
    assert.deepEqual(await readdir(home), [".qoder-cn"]);
  } finally { await chmod(dir, 0o755); }
  await symlink(dir, join(home, ".claude"), "dir");
  await assert.rejects(planInstall({ home, host: "claude", module: "docs" }));
});

test("Claude rewrites equivalent decimals without rounding or changing strings", async t => {
  const { files, replay } = await fixture(t);
  const path = ".claude.json";
  files.set(path, Buffer.from('{"values":[1.0,0.50,50e-2,-1.230E+02,1e-7,0.00,9007199254740991.0,"1.00"]}'));
  await replay("claude", "fast");
  assert.deepEqual(JSON.parse(files.get(path)).values, [1, 0.5, 0.5, -123, 1e-7, 0, Number.MAX_SAFE_INTEGER, "1.00"]);
  assert.deepEqual(await replay("claude", "fast"), []);
});

test("JSON rejects unsafe integers, rounded numbers, negative zero and duplicate keys", () => {
  for (const token of ["9007199254740992", "-9007199254740993", "9007199254740992.0",
    "9.007199254740993e15", "1.0000000000000001", "0.50000000000000001",
    "1234567890123456789e-20", "1e309", "1e-999", "4e-324", "-0", "-0.00"]) {
    assert.throws(() => parseJson('{"nested":[' + token + ']}', "config"), /conflict/, token);
  }
  assert.throws(() => parseJson('{"x":{"a":1.0,"\\u0061":0.50}}', "config"), /conflict/);
});
