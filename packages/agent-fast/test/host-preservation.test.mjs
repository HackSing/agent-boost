import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writeFakeCodexExecutable } from "./fake-codex.mjs";

const cli = fileURLToPath(new URL("../dist/agent-fast.mjs", import.meta.url));
const claude = ".claude/settings.json";
const codex = ".codex/hooks.json";
const toml = ".codex/config.toml";
const gemini = ".gemini/config/config.json";
const plugin = ".gemini/config/plugins/agent-fast";

function fixture(t, target) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-preservation-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = name => path.join(home, name);
  const read = name => fs.readFileSync(file(name), "utf8");
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof value === "string" ? value : JSON.stringify(value));
  };
  const env = {
    HOME: home, USERPROFILE: home, PATH: file("bin"), SystemRoot: process.env.SystemRoot,
    AGENT_FAST_CODEX_BIN: writeFakeCodexExecutable(file("bin")),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: file("gitconfig"),
  };
  const snapshot = () => fs.readdirSync(home, { recursive: true }).sort().map(name =>
    [name, fs.statSync(file(name)).isFile() ? fs.readFileSync(file(name)) : null]);
  function run(action = "install", error) {
    const before = error && snapshot();
    const args = [cli, action, "--targets", target, "--json"];
    if (action === "install" && target === "antigravity") args.push("--replace-agy-fast");
    const result = spawnSync(process.execPath, args, { env, cwd: home, encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    if (error) {
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, error);
      assert.deepEqual(snapshot(), before);
    } else assert.equal(result.status, 0, result.stderr);
  }
  return { file, read, write, run, snapshot };
}

for (const [host, name] of [["claude", ".claude.json"], ["claude", claude],
  ["codex", codex], ["antigravity", gemini]]) {
  test(`${name} rejects malformed, non-object and unreadable input before any writes`, t => {
    const { file, write, run } = fixture(t, host);
    write(name, '{"private":1,}');
    run("install", /Invalid JSON/);
    write(name, "[]");
    run("install", /expected a JSON object/);
    fs.rmSync(file(name));
    fs.mkdirSync(file(name));
    run("install", /Cannot read/);
    fs.rmdirSync(file(name));
    run();
    write(name, "{");
    run("uninstall", /Invalid JSON/);
  });
}

for (const [index, fixtureData] of [
  ["claude", ".claude.json", { mcpServers: { "agent-fast": { command: "user" } } }],
  ["claude", claude, { hooks: { SessionStart: {} } }],
  ["claude", ".claude/CLAUDE.md", "<!-- agent-fast:start -->\n"],
  ["codex", codex, { hooks: [] }],
  ["codex", toml, "[mcp_servers.'agent-fast']\ncommand='foreign'\n"],
  ["codex", toml, "# agent-fast:start\n"],
  ["codex", toml, "# agent-fast:end\n# agent-fast:start\n"],
  ["codex", toml, "# agent-fast:start\n# agent-fast:end\n".repeat(2)],
  ["codex", ".codex/AGENTS.md", "<!-- agent-fast:end -->\n"],
  ["antigravity", gemini, { plugins: { "agent-fast": { enabled: false } } }],
  ["antigravity", plugin + "/plugin.json", { name: "agent-fast" }],
  ["dsh", ".dsh/agent-fast/dsh-plugin.mjs", "user code"],
  ["pi", ".pi/agent/skills/agent-fast/SKILL.md", "user rules"],
].entries()) {
  const [target, filename, contents] = fixtureData;
  test(`conflict ${index} leaves ${filename} and sibling files intact`, t => {
    const { write, run } = fixture(t, target);
    write(filename, contents);
    for (const action of ["install", "uninstall"]) run(action, /unmanaged|markers|expected/i);
  });
}

const foreign = command => ({ type: "command", command });
const group = command => ({ hooks: [foreign(command)] });
for (const [host, name] of [["claude", claude], ["codex", codex]]) {
  test(`${host} repairs in place and removes only the managed handler`, t => {
    const { run, read, write, snapshot } = fixture(t, host);
    run();
    const managed = JSON.parse(read(name)).hooks.SessionStart[0].hooks[0];
    const other = foreign("echo " + managed.command);
    const mixed = { matcher: "startup", hooks: [other, { ...managed, timeout: 42 }, foreign("after")] };
    const groups = [group("before"), mixed, group("last")];
    write(name, { keep: true, hooks: { Stop: [group("stop")], SessionStart: groups } });
    run();
    mixed.hooks[1] = managed;
    assert.deepEqual(JSON.parse(read(name)).hooks.SessionStart, groups);
    if (host === "codex") {
      assert.match(read(toml), /:session_start:1:1/);
      assert.doesNotMatch(read(toml), /:session_start:0:0/);
    }
    const before = snapshot();
    run();
    assert.deepEqual(snapshot(), before);
    run("uninstall");
    mixed.hooks.splice(1, 1);
    assert.deepEqual(JSON.parse(read(name)), { keep: true, hooks: { Stop: [group("stop")], SessionStart: groups } });
  });
}

for (const mixed of [false, true]) {
  test(`Codex blocks unsafe ${mixed ? "handler" : "group"} shifts with indexed third-party state`, t => {
    const { file, run, read, write } = fixture(t, "codex");
    write(codex, { hooks: { SessionStart: [group("first")] } });
    run();
    const doc = JSON.parse(read(codex));
    const groups = doc.hooks.SessionStart;
    if (mixed) groups[1].hooks.push(foreign("later"));
    else groups.push(group("later"));
    write(codex, doc);
    const state = index => `[hooks.state.'${file(codex)}:session_start:${index}']\nenabled = false\ntrusted_hash = "sha256:${"a".repeat(64)}"\n`;
    const prior = state("0:0");
    const later = state(mixed ? "1:1" : "2:0");
    const config = prior + read(toml) + later;
    write(toml, config);
    run();
    assert.deepEqual(JSON.parse(read(codex)), doc);
    assert.equal(read(toml), config);
    run("uninstall", /shifting hooks.state/);
    write(toml, config.slice(0, -later.length));
    run("uninstall");
    assert.equal(read(toml), prior);
  });
}

test("Antigravity validates generated documents and preserves user plugin files", t => {
  const { run, read, write } = fixture(t, "antigravity");
  write(gemini, { private: 1, plugins: { "agy-fast": { enabled: true, keep: true } } });
  write(".gemini/config/plugins/agy-fast/custom", "keep");
  run();
  run();
  const hooks = plugin + "/hooks.json";
  const original = read(hooks);
  write(hooks, "{");
  run("install", /Invalid JSON/);
  run("uninstall", /Invalid JSON/);
  write(hooks, original);
  write(plugin + "/AGENTS.local.md", "keep");
  run("uninstall");
  assert.equal(read(plugin + "/AGENTS.local.md"), "keep");
  assert.deepEqual(JSON.parse(read(gemini)), { private: 1, plugins: { "agy-fast": { enabled: false, keep: true } } });
});

test("Codex never reuses a disabled append slot or an ambiguous state table", t => {
  const { file, run, write } = fixture(t, "codex");
  const key = file(codex) + ":session_start:0:0";
  write(toml, `[hooks.state.'${key}']\nenabled = false\n`);
  run("install", /disabled hooks.state/);
  write(toml, `[hooks.state]\n'${key}' = { enabled = false }\n`);
  run("install", /unsupported indexed/);
  write(toml, "[mcp_servers.agent-fast\n");
  run("install", /malformed MCP/);
});

for (const [host, name] of [["claude", claude], ["codex", codex]]) {
  test(`${host} refuses duplicate managed handlers before touching sibling files`, t => {
    const { read, write, run } = fixture(t, host);
    run();
    const doc = JSON.parse(read(name));
    doc.hooks.SessionStart.push(doc.hooks.SessionStart[0]);
    write(name, doc);
    run("install", /duplicate managed/);
    run("uninstall", /duplicate managed/);
  });
}

test("Antigravity preserves modified bundles even when the generated header remains", t => {
  const { read, write, run } = fixture(t, "antigravity");
  run();
  for (const name of ["mcp-server.mjs", "hook-bridge.mjs"]) {
    const file = plugin + "/dist/" + name;
    const original = read(file);
    write(file, original + "\n// local changes\n");
    for (const action of ["install", "uninstall"]) run(action, /modified agent-fast plugin/);
    write(file, original);
  }
  write(gemini, { plugins: { "agent-fast": { enabled: true, custom: "keep" } } });
  write(plugin + "/dist/local.js", "// keep");
  run("uninstall");
  assert.equal(read(plugin + "/dist/local.js"), "// keep");
  assert.deepEqual(JSON.parse(read(gemini)).plugins["agent-fast"], { custom: "keep" });
});

test("Codex refuses custom arguments inside an otherwise generated MCP block", t => {
  const { read, write, run } = fixture(t, "codex");
  run();
  write(toml, read(toml).replace('args = [', 'args = ["custom", '));
  for (const action of ["install", "uninstall"]) run(action, /unexpected MCP arguments/);
});

test("truncated markers and unreadable rules stop writes to sibling files", t => {
  const { file, write, run } = fixture(t, "claude");
  const rules = ".claude/CLAUDE.md";
  run();
  write(rules, "<!-- agent-fast:start\nkeep\n<!-- agent-fast:end\n");
  for (const action of ["install", "uninstall"]) run(action, /markers/);
  fs.writeFileSync(file(rules), Buffer.from([0xff, 0xff]));
  for (const action of ["install", "uninstall"]) run(action, /Cannot read/);
});

test("Codex rejects malformed documents before install, repair or uninstall", t => {
  const { run, read, write } = fixture(t, "codex");
  for (const bad of ["[broken", "unclosed = [1,", "key=1\nkey=2", 'x = "\\q"', "[a]\n[a]"]) {
    write(toml, bad);
    run("install", /invalid TOML/);
  }
  write(toml, "");
  run();
  const original = read(toml);
  for (const bad of ["[broken", "unowned = 42", "x = '''unfinished"]) {
    write(toml, original + bad);
    for (const action of ["install", "uninstall"]) run(action, /TOML/);
  }
});

test("Codex validates the proposed merge and preserves complex foreign TOML verbatim", t => {
  const { run, write, read } = fixture(t, "codex");
  write(toml, "[[hooks.state]]\nenabled = false");
  run("install", /expected a TOML table/);
  write(toml, 'mcp_servers = { other = { command = "other" } }\n');
  run("install", /invalid TOML/);
  write(toml, '["mcp_servers"."agent\\u002dfast"]\ncommand = "user"');
  run("install", /unmanaged/);
  const foreign = [
    '# keep """ and [quoted.keys]', 'model = "gpt"', 'notes = """',
    '[mcp_servers.agent-fast]', 'text :session_start:1:0', '"""',
    'big = 9223372036854775807', 'date = 2024-05-01T12:01:00Z',
    'items = [1, { key = "value" }, true]', '[[plugins]]', 'name = "alpha"',
    '[[plugins]]', 'name = "beta"', '[mcp_servers."other.host"]', "command = 'x'", "",
  ].join("\r\n");
  write(toml, foreign);
  run();
  run();
  assert.ok(read(toml).startsWith(foreign));
  run("uninstall");
  assert.equal(read(toml), foreign);
});

test("Codex migrates disabled state only with the managed hook, including mixed groups", t => {
  const { run, read, write, file } = fixture(t, "codex");
  const keep = `[hooks.state.'${file(codex)}:session_start:0:0']\nenabled = true\n`;
  write(toml, keep);
  write(codex, { hooks: { SessionStart: [group("orca")] } });
  run();
  const doc = JSON.parse(read(codex));
  const managed = doc.hooks.SessionStart.pop().hooks[0];
  managed.command = managed.command.replace(/"[^"]+hook-bridge.mjs"/, '"/old/path/hook-bridge.mjs"');
  doc.hooks.SessionStart.push(group("another"), { hooks: [foreign("before"), managed] });
  write(codex, doc);
  write(toml, keep + read(toml).slice(keep.length).replaceAll("enabled = true", "enabled = false")
    .replaceAll(/sha256:[a-f0-9]{64}/g, "sha256:" + "0".repeat(64)));
  run();
  const config = read(toml);
  assert.ok(config.startsWith(keep));
  assert.match(config, /:session_start:2:1'\]\nenabled = false/);
  assert.doesNotMatch(config, /:session_start:1:0|sha256:0{64}/);
  assert.doesNotMatch(read(codex), /old\/path/);
  run();
  assert.equal(read(toml), config);
  run("uninstall");
  assert.equal(read(toml), keep);
  assert.deepEqual(JSON.parse(read(codex)).hooks.SessionStart, [group("orca"), group("another"), group("before")]);
});

test("Codex keeps disabled trust offline and refuses to guess after a command change", t => {
  const { run, read, write } = fixture(t, "codex");
  run();
  const disabled = read(toml).replaceAll("enabled = true", "enabled = false");
  write(toml, disabled);
  write("bin/fake-codex.mjs", 'console.log(JSON.stringify({ id: 1, error: "offline" }))');
  run();
  assert.equal(read(toml), disabled);
  write(codex, read(codex).replace("hook-bridge.mjs", "moved/hook-bridge.mjs"));
  run("install", /cannot safely migrate disabled/);
  write(codex, { hooks: { SessionStart: [group("third-party")] } });
  run("install", /disabled state without/);
});

test("Codex repairs a moved command without turning a disabled hook back on", t => {
  const { run, read, write } = fixture(t, "codex");
  run();
  const original = read(codex);
  write(codex, original.replace("hook-bridge.mjs", "old/hook-bridge.mjs"));
  write(toml, read(toml).replace("enabled = true", "enabled=false"));
  run();
  assert.equal(read(codex), original);
  assert.match(read(toml), /enabled = false/);
  assert.doesNotMatch(read(toml), /enabled = true/);
});

test("Codex sees escaped, inline third-party indexes before removing a handler", t => {
  const { run, read, write, file } = fixture(t, "codex");
  run();
  const doc = JSON.parse(read(codex));
  doc.hooks.SessionStart.push(group("orca"));
  write(codex, doc);
  const key = JSON.stringify(file(codex) + ":session_start:1:0").replace("session_start", "session\\u005fstart");
  write(toml, `[hooks.state]\n${key} = { enabled = false }\n` + read(toml));
  run("uninstall", /shifting hooks.state/);
});

test("Antigravity routing follows available tools and a single reading budget", async () => {
  const { buildRoutingRulesMarkdown } = await import("../dist/planning/index.mjs");
  const all = ["quick_outline", "read_slices", "batch_search", "apply_edits", "run_checks"];
  for (const tools of [[], ["batch_search", "quick_outline"], all]) {
    const rule = buildRoutingRulesMarkdown("antigravity", tools);
    assert.match(rule, /up to 300 lines/);
    assert.match(rule, /over 300 lines/);
    assert.doesNotMatch(rule, /800/);
    for (const name of all) assert.equal(rule.includes(name), tools.includes(name));
  }
});

test("Antigravity preserves handwritten changes to generated routing", t => {
  const { read, write, run } = fixture(t, "antigravity");
  run();
  const file = plugin + "/rules/AGENTS.md";
  const edited = read(file) + "\nUse my local tools.\n";
  write(file, edited);
  for (const action of ["install", "uninstall"]) run(action, /modified agent-fast plugin/);
  assert.equal(read(file), edited);
});

test("investigation route is present once across hosts, including minimal profiles", async () => {
  const { buildRoutingRulesMarkdown } = await import("../dist/planning/index.mjs");
  for (const host of ["antigravity", "codex", "claude", "dsh", "pi"]) {
    for (const tools of [[], ["batch_search", "quick_outline"]]) {
      const rules = buildRoutingRulesMarkdown(host, tools);
      assert.equal(rules.split("Complex faults only").length, 2);
      assert.match(rules, /reachable calls from candidate definitions/);
      assert.match(rules, /native search/);
      assert.match(rules, /first broken invariant/);
      assert.match(rules, /different outcomes for competing causes/);
    }
  }
});

test("Antigravity upgrades exact previous routing without duplicating instructions", t => {
  const { read, write, run } = fixture(t, "antigravity");
  run();
  const file = plugin + "/rules/AGENTS.md";
  const current = read(file);
  write(file, current.replace(/^Simple local fault:.*\n/m, ""));
  run();
  assert.equal(read(file), current);
});
