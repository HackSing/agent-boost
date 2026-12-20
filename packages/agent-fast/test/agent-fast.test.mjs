import { writeFakeCodexExecutable } from "./fake-codex.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import * as zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "dist", "agent-fast.mjs");
const HOOK_BIN = path.join(REPO_ROOT, "dist", "hook-bridge.mjs");
const MCP_BIN = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
const DSH_PLUGIN_BIN = path.join(REPO_ROOT, "dist", "dsh-plugin.mjs");

function runNode(script, args, opts = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    ...opts,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function codexTestEnv(home, extra = {}) {
  const windowsProgramFiles = path.join(home, "ProgramFiles");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    ORCA_USER_DATA_PATH: "",
    DSH_HOME: "",
    PATH: `/usr/bin:/bin:${path.dirname(process.execPath)}`,
    ProgramFiles: windowsProgramFiles,
    ProgramW6432: windowsProgramFiles,
    "ProgramFiles(x86)": windowsProgramFiles,
    AGENT_FAST_CODEX_BIN: "",
    CODEX_CLI_PATH: "",
    NODE_OPTIONS: `--require="${path.join(REPO_ROOT, "test", "isolate-codex.cjs")}"`,
    ...extra,
  };
}

function fakeCodexHookHash(eventKey, matcher, handler) {
  const payload = JSON.stringify({
    eventKey,
    matcher: matcher ?? null,
    command: handler.command ?? null,
    timeout: handler.timeout ?? null,
    statusMessage: handler.statusMessage ?? null,
    async: handler.async ?? false,
  });
  return `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
}

function readHooksStateEntries(text) {
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[hooks\.state\.'([^']+)'\]\s*$/.exec(line);
    if (/^\s*\[/.test(line)) {
      if (header) {
        current = { key: header[1], enabled: undefined, hash: undefined };
        entries.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const enabled = /^\s*enabled\s*=\s*(true|false)\s*$/.exec(line);
    if (enabled) current.enabled = enabled[1] === "true";
    const hash = /^\s*trusted_hash\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (hash) current.hash = hash[1];
  }
  return entries;
}

function codexHookStateKey(hooksJsonPath, eventKey, groupIndex, hookIndex = 0) {
  return `${path.resolve(hooksJsonPath)}:${eventKey}:${groupIndex}:${hookIndex}`;
}

function codexHookStateKeyVariants(hooksJsonPath, eventKey, groupIndex, hookIndex = 0) {
  const nativePath = path.resolve(hooksJsonPath);
  const forwardPath = nativePath.replace(/\\/g, "/");
  const keys = [codexHookStateKey(nativePath, eventKey, groupIndex, hookIndex)];
  if (forwardPath !== nativePath) {
    keys.push(`${forwardPath}:${eventKey}:${groupIndex}:${hookIndex}`);
  }
  return keys;
}

function patchHooksStateEntry(text, key, patch) {
  const lines = text.split(/\r?\n/);
  let currentKey = null;
  for (let i = 0; i < lines.length; i += 1) {
    const header = /^\s*\[hooks\.state\.'([^']+)'\]\s*$/.exec(lines[i]);
    if (/^\s*\[/.test(lines[i])) {
      currentKey = header ? header[1] : null;
      continue;
    }
    if (currentKey !== key) continue;
    if (patch.enabled !== undefined && /^\s*enabled\s*=/.test(lines[i])) {
      lines[i] = `enabled = ${patch.enabled}`;
    }
    if (patch.hash !== undefined && /^\s*trusted_hash\s*=/.test(lines[i])) {
      lines[i] = `trusted_hash = "${patch.hash}"`;
    }
  }
  return lines.join("\n");
}

function stripHooksStateSections(text) {
  const out = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[hooks\.state\.'/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/^\s*(enabled|trusted_hash)\s*=/.test(line) || line.trim() === "") {
        continue;
      }
      skipping = false;
    }
    out.push(line);
  }
  return out.join("\n");
}

test("direct CLI tools work without MCP (outline, search, brief)", () => {
  const outlineRes = runNode(CLI_BIN, ["outline", "src/core/budget.ts", "--skeleton", "--cwd", REPO_ROOT]);
  assert.equal(outlineRes.status, 0, outlineRes.stderr);
  assert.match(outlineRes.stdout, /BUDGET_POLICIES/);
  assert.match(outlineRes.stdout, /resolveToolsForHost/);

  const searchRes = runNode(CLI_BIN, [
    "search",
    "--cwd",
    REPO_ROOT,
    "--path",
    "src/core",
    "--text",
    "resolveToolsForHost",
  ]);
  assert.equal(searchRes.status, 0, searchRes.stderr);
  assert.match(searchRes.stdout, /budget\.ts/);

  const briefRes = runNode(CLI_BIN, ["brief", "--host", "pi"]);
  assert.equal(briefRes.status, 0, briefRes.stderr);
  assert.match(briefRes.stdout, /name: agent-fast/);
  assert.match(briefRes.stdout, /first broken invariant/);
  assert.ok(Buffer.byteLength(briefRes.stdout, "utf8") < 1664, "pi brief including investigation route");
});

test("worktree snapshot cache detects linked git worktree and hits cache on second run", () => {
  const tmp = makeTempDir("agent-fast-wt-");
  const cacheDir = path.join(tmp, "cache");
  const mainRepo = path.join(tmp, "repo");
  const linkedWt = path.join(tmp, "wt-feature");
  fs.mkdirSync(mainRepo, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, env: gitEnv });
  fs.writeFileSync(
    path.join(mainRepo, "package.json"),
    JSON.stringify({ name: "demo-wt", scripts: { test: "echo ok" } }),
  );
  execFileSync("git", ["add", "."], { cwd: mainRepo, env: gitEnv });
  execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, env: gitEnv });
  execFileSync("git", ["worktree", "add", "-b", "feat/demo", linkedWt], {
    cwd: mainRepo,
    env: gitEnv,
  });

  const env = {
    ...process.env,
    AGENT_FAST_CACHE_DIR: cacheDir,
    ORCA_WORKTREE_ID: "wt-orca-01",
  };

  const first = runNode(CLI_BIN, ["snapshot", "--cwd", linkedWt, "--host", "claude", "--json"], { env });
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.cacheHit, false);
  assert.equal(firstJson.worktree.isLinkedWorktree, true);
  assert.match(firstJson.markdown, /\[agent-fast startup snapshot\]/);
  assert.match(firstJson.markdown, /orca-worktree=wt-orca-01/);

  const second = runNode(CLI_BIN, ["snapshot", "--cwd", linkedWt, "--host", "claude", "--json"], { env });
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.ok, true);
  assert.equal(secondJson.cacheHit, true);
  assert.equal(secondJson.markdown, firstJson.markdown);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("hook-bridge translates SessionStart payload accurately for all 5 host protocols", () => {
  const stdinPayload = JSON.stringify({ cwd: REPO_ROOT });
  const cacheDir = makeTempDir("agent-fast-hook-cache-");
  const env = { ...process.env, AGENT_FAST_CACHE_DIR: cacheDir };

  const agy = runNode(HOOK_BIN, ["session-start", "--host", "antigravity"], {
    input: stdinPayload,
    env,
  });
  assert.equal(agy.status, 0, agy.stderr);
  const agyOut = JSON.parse(agy.stdout);
  assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\[agent-fast startup snapshot\]/);

  for (const host of ["claude", "codex"]) {
    const res = runNode(HOOK_BIN, ["session-start", "--host", host, "--tag", `agent-fast-${host}`], {
      input: stdinPayload,
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(out.hookSpecificOutput.additionalContext, /\[agent-fast startup snapshot\]/);
  }

  const piRes = runNode(HOOK_BIN, ["session-start", "--host", "pi"], {
    input: stdinPayload,
    env,
  });
  assert.equal(piRes.status, 0, piRes.stderr);
  const piOut = JSON.parse(piRes.stdout);
  assert.match(piOut.snapshot, /\[agent-fast startup snapshot\]/);
  assert.equal(piOut.workspaceDir, REPO_ROOT);

  const rawRes = runNode(HOOK_BIN, ["session-start", "--host", "raw"], {
    input: stdinPayload,
    env,
  });
  assert.equal(rawRes.status, 0, rawRes.stderr);
  assert.match(rawRes.stdout, /^\[agent-fast startup snapshot\]/);

  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("multi-host install -> doctor -> uninstall is idempotent and preserves existing user configs", () => {
  const fakeHome = makeTempDir("agent-fast-home-");
  // Seed pre-existing configs for all supported hosts, including legacy agy-fast.
  fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".gemini", "config", "config.json"),
    JSON.stringify({ plugins: { "agy-fast": { enabled: true } } }, null, 2),
  );

  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".claude.json"),
    JSON.stringify({ mcpServers: { existing_srv: { command: "echo" } } }, null, 2),
  );
  fs.writeFileSync(
    path.join(fakeHome, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep-me" }] }] } }, null, 2),
  );
  fs.writeFileSync(path.join(fakeHome, ".claude", "CLAUDE.md"), "# My Existing Claude Rules\n");

  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".codex", "config.toml"), 'model = "gpt-5"\n');
  fs.writeFileSync(
    path.join(fakeHome, ".codex", "hooks.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo orca-keep" }] }] } }, null, 2),
  );
  fs.writeFileSync(path.join(fakeHome, ".codex", "AGENTS.md"), "# Existing Codex Rules\n");

  fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".orca", "agent-hooks"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".orca", "agent-hooks", "claude-hook.sh"), "#!/bin/sh\n");

  fs.mkdirSync(path.join(fakeHome, ".dsh"));
  const fakeCodexBin = writeFakeCodexExecutable(path.join(fakeHome, "fake-codex"));
  // Keep PATH minimal so agy CLI doesn't touch the real user home
  const env = {
    ...codexTestEnv(fakeHome),
    AGENT_FAST_CODEX_BIN: fakeCodexBin,
  };

  // 1. Dry-run without --replace-agy-fast must warn about legacy conflict
  const dryRes = runNode(CLI_BIN, ["install", "--dry-run", "--json"], { env });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryJson = JSON.parse(dryRes.stdout);
  const agyDry = dryJson.outcomes.find((o) => o.host === "antigravity");
  assert.ok(agyDry.warnings.some((w) => w.includes("agy-fast")));

  // 2. Real install with --replace-agy-fast across all auto-detected agents
  const instRes = runNode(CLI_BIN, ["install", "--replace-agy-fast", "--json"], { env });
  assert.equal(instRes.status, 0, instRes.stderr);
  const instJson = JSON.parse(instRes.stdout);
  assert.equal(instJson.outcomes.length, 5);
  const dshPatch = path.join(fakeHome, ".dsh", "cordis.patch.yml");
  const dshRows = parse(fs.readFileSync(dshPatch, "utf8"));
  assert.equal(dshRows[0].insert[0].id, "agent-fast-dsh");
  assert.equal(dshRows[0].insert[0].name, "./agent-fast/dsh-plugin.mjs");
  assert.equal(dshRows[0].insert[0].config.profile, "default");
  assert.equal(dshRows[0].insert[0].config.interceptPwsh, true);
  assert.ok(fs.existsSync(path.join(fakeHome, ".dsh", "agent-fast", "dsh-plugin.mjs")));
  const dshRules = fs.readFileSync(path.join(fakeHome, ".dsh", "AGENTS.md"), "utf8");
  assert.match(dshRules, /`batch_search`/);
  assert.doesNotMatch(dshRules, /mcp__agent-fast__/);

  // Verify Antigravity replaced legacy agy-fast cleanly
  const agyCfg = JSON.parse(
    fs.readFileSync(path.join(fakeHome, ".gemini", "config", "config.json"), "utf8"),
  );
  assert.equal(agyCfg.plugins["agy-fast"].enabled, false);
  assert.ok(fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "agent-fast", "plugin.json")));

  // Verify Claude trimmed MCP (4 tools, no apply_edits) + preserved existing server & hook
  const claudeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
  assert.ok(claudeJson.mcpServers.existing_srv);
  assert.ok(claudeJson.mcpServers["agent-fast"]);
  assert.ok(
    claudeJson.mcpServers["agent-fast"].args.includes("batch_search,quick_outline,read_slices,run_checks"),
  );
  const claudeSettings = JSON.parse(
    fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"),
  );
  assert.equal(claudeSettings.hooks.SessionStart.length, 2);
  const installedClaudeHookCmd = claudeSettings.hooks.SessionStart[1].hooks[0].command;
  assert.match(installedClaudeHookCmd, /--tag agent-fast-session-start/);
  assert.doesNotMatch(installedClaudeHookCmd, /#/, "hook commands must not rely on POSIX '#' comments");

  // Verify Codex config.toml preserved model = "gpt-5" and added [mcp_servers.agent-fast]
  const codexToml = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /model = "gpt-5"/);
  assert.match(codexToml, /\[mcp_servers\.agent-fast\]/);
  const codexHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, ".codex", "hooks.json"), "utf8"));
  const installedCodexHookCmd = codexHooks.hooks.SessionStart[1].hooks[0].command;
  assert.match(installedCodexHookCmd, /--tag agent-fast-codex-session-start/);
  assert.doesNotMatch(installedCodexHookCmd, /#/, "codex hook command must be Windows cmd.exe safe");
  assert.match(codexToml, /\[hooks\.state\.'[^']*:session_start:1:0'\]/);
  const codexStateAfterInstall = readHooksStateEntries(codexToml);
  const installedCodexHash = fakeCodexHookHash(
    "session_start",
    null,
    codexHooks.hooks.SessionStart[1].hooks[0],
  );
  const installedCodexState = codexStateAfterInstall.find(
    (entry) => entry.key === codexHookStateKey(path.join(fakeHome, ".codex", "hooks.json"), "session_start", 1),
  );
  assert.ok(installedCodexState, "Codex trust entry should be written for the hook index");
  assert.equal(installedCodexState.enabled, true);
  assert.equal(installedCodexState.hash, installedCodexHash);

  // Verify pi got CLI shim + Skill + TS Extension (zero MCP bloat)
  assert.ok(fs.existsSync(path.join(fakeHome, ".pi", "agent", "skills", "agent-fast", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(fakeHome, ".pi", "agent", "extensions", "agent-fast-snapshot.ts")));

  // 3. Doctor reports all hosts configured & healthy
  const docRes = runNode(CLI_BIN, ["doctor", "--json"], { env });
  assert.equal(docRes.status, 0, docRes.stderr);
  const docJson = JSON.parse(docRes.stdout);
  for (const host of ["antigravity", "claude", "codex", "dsh", "pi"]) {
    const h = docJson.hosts.find((x) => x.host === host);
    assert.equal(h.configured, true, `${host} should be configured`);
    assert.equal(h.healthy, true, `${host} should be healthy`);
  }

  // 4. Uninstall cleanly restores configs without losing pre-existing user entries
  const unRes = runNode(CLI_BIN, ["uninstall", "--json"], { env });
  assert.equal(unRes.status, 0, unRes.stderr);
  assert.deepEqual(parse(fs.readFileSync(dshPatch, "utf8")), []);
  assert.ok(!fs.existsSync(path.join(fakeHome, ".dsh", "agent-fast", "dsh-plugin.mjs")));

  const claudeAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
  assert.ok(claudeAfter.mcpServers.existing_srv);
  assert.equal(claudeAfter.mcpServers["agent-fast"], undefined);

  const claudeMdAfter = fs.readFileSync(path.join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
  assert.match(claudeMdAfter, /# My Existing Claude Rules/);
  assert.doesNotMatch(claudeMdAfter, /agent-fast:start/);

  const codexTomlAfter = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
  assert.match(codexTomlAfter, /model = "gpt-5"/);
  assert.doesNotMatch(codexTomlAfter, /\[mcp_servers\.agent-fast\]/);
  assert.doesNotMatch(codexTomlAfter, /\[hooks\.state\./);

  fs.rmSync(fakeHome, { recursive: true, force: true });
});

function listMcpTools(args) {
  const initReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
  });
  const listReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

  const res = runNode(MCP_BIN, args, {
    input: `${initReq}\n${listReq}\n`,
  });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
  const listResp = lines.find((m) => m.id === 2);
  return listResp.result.tools.map((t) => t.name).sort();
}

test("MCP server initializes and filters tools per --host", () => {
  for (const host of ["claude", "dsh"]) {
    assert.deepEqual(listMcpTools(["--host", host]), ["batch_search", "quick_outline", "read_slices", "run_checks"]);
  }
});

test("DSH preserves Cordis patches, installs the native plugin, and round-trips profiles", (t) => {
  const home = makeTempDir("agent-fast-dsh-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "custom dsh");
  const file = path.join(dir, "cordis.patch.yml");
  const instructions = path.join(dir, "AGENTS.md");
  const pluginFile = path.join(dir, "agent-fast", "dsh-plugin.mjs");
  const originalRules = "\uFEFF# Existing rules\r\n\r\nKeep my spacing.  ";
  const readRules = () => fs.readFileSync(instructions, "utf8");
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: "~/custom dsh" };
  const run = (action, ...extra) => {
    const res = runNode(CLI_BIN, [action, "--targets", "dsh", "--json", ...extra], { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).outcomes[0];
  };
  assert.equal(run("install", "--dry-run").status, "dry-run");
  assert.ok(!fs.existsSync(dir));
  fs.mkdirSync(dir);
  fs.writeFileSync(instructions, originalRules);
  const read = () => fs.readFileSync(file, "utf8");
  for (const original of [
    "# default\r\n[]\r\n",
    "[{ id: existing, disabled: true }]\n",
    "# custom\r\n- id: existing\r\n  config:\r\n    value: !!js process.env.TEST # keep verbatim\r\n",
  ]) {
    fs.writeFileSync(file, original, { mode: 0o600 });
    assert.equal(run("install").status, "installed");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const installed = read();
    const rows = parse(installed, { logLevel: "silent" });
    const managed = rows.filter(
      r => r.insert?.[0]?.id === "agent-fast-dsh" || r.insert?.[0]?.id === "agent-fast-mcp",
    );
    assert.equal(managed.length, 1);
    assert.equal(managed[0].insert[0].id, "agent-fast-dsh");
    assert.equal(managed[0].insert[0].name, "./agent-fast/dsh-plugin.mjs");
    assert.deepEqual(managed[0].insert[0].config, {
      profile: "default",
      snapshot: true,
      interceptPwsh: true,
    });
    assert.ok(fs.existsSync(pluginFile));
    assert.deepEqual(fs.readFileSync(pluginFile), fs.readFileSync(DSH_PLUGIN_BIN));
    const defaultRules = readRules();
    assert.ok(defaultRules.startsWith(originalRules));
    assert.match(defaultRules, /`run_checks`/);
    assert.doesNotMatch(defaultRules, /mcp__agent-fast__|apply_edits|(?<!\r)\n/);
    assert.deepEqual(run("install").changes, []);
    assert.equal(read(), installed);
    assert.equal(run("uninstall", "--dry-run").status, "dry-run");
    assert.equal(read(), installed);
    assert.equal(readRules(), defaultRules);
    for (const [profile, expected] of [
      ["minimal", ["batch_search", "quick_outline"]],
      ["readonly", ["batch_search", "quick_outline", "read_slices"]],
      ["full", ["apply_edits", "batch_search", "quick_outline", "read_slices", "run_checks"]],
    ]) {
      run("install", "--profile", profile);
      const entries = parse(read(), { logLevel: "silent" })
        .flatMap(r => r.insert ?? [])
        .filter(r => r.id === "agent-fast-dsh");
      assert.equal(entries.length, 1);
      const [entry] = entries;
      assert.equal(entry.id, "agent-fast-dsh");
      assert.equal(entry.name, "./agent-fast/dsh-plugin.mjs");
      assert.equal(entry.config.profile, profile);
      const listed = [...readRules().matchAll(/^- `([a-z_]+)`/gm)].map(m => m[1]);
      assert.deepEqual(listed.sort(), expected);
      assert.doesNotMatch(readRules(), /mcp__agent-fast__/);
    }
    assert.equal(run("uninstall").status, "uninstalled");
    assert.equal(read(), original);
    assert.equal(readRules(), originalRules);
    assert.ok(!fs.existsSync(pluginFile));
    assert.equal(run("uninstall").status, "not-installed");
  }
  assert.ok(!fs.existsSync(path.join(home, ".dsh")));
  const brief = runNode(CLI_BIN, ["brief", "--host", "dsh"]);
  assert.match(brief.stdout, /`batch_search`/);
  assert.doesNotMatch(brief.stdout, /mcp__agent-fast__/);
  // Preserve the first-pass investigation procedure in the default DSH brief.
  assert.match(brief.stdout, /first broken invariant/);
  assert.ok(Buffer.byteLength(brief.stdout) < 1536);
  assert.doesNotMatch(brief.stdout, /`apply_edits`/);
});

test("DSH MCP fallback migrates to native and doctor detects leftovers and stale plugin files", (t) => {
  const home = makeTempDir("agent-fast-dsh-migrate-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "dsh home");
  const file = path.join(dir, "cordis.patch.yml");
  const rules = path.join(dir, "AGENTS.md");
  const pluginFile = path.join(dir, "agent-fast", "dsh-plugin.mjs");
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: dir };
  const runJson = (args) => {
    const res = runNode(CLI_BIN, args, { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const run = (action, ...extra) => {
    const parsed = runJson([action, "--targets", "dsh", "--json", ...extra]);
    return parsed.outcomes[0];
  };
  const doctor = () => runJson(["doctor", "--json"]).hosts.find(h => h.host === "dsh");
  const foreignBlock = "# keep comment\r\n- id: foreign\r\n  config:\r\n    value: !!js process.env.FOREIGN # keep\r\n";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, foreignBlock);
  fs.writeFileSync(rules, "# user rules\n");

  const mcp = run("install", "--dsh-transport", "mcp");
  assert.equal(mcp.deliveryMode, "mcp-trimmed");
  assert.ok(!fs.existsSync(pluginFile));
  const mcpText = fs.readFileSync(file, "utf8");
  assert.match(mcpText, /# keep comment/);
  assert.match(mcpText, /!!js process\.env\.FOREIGN # keep/);
  const mcpRows = parse(mcpText, { logLevel: "silent" });
  assert.equal(mcpRows.length, 2);
  const legacy = mcpRows.find(r => r.insert?.[0]?.id === "agent-fast-mcp");
  assert.ok(legacy);
  assert.equal(legacy.insert[0].config.serverName, "agent-fast");
  assert.deepEqual(
    listMcpTools(legacy.insert[0].config.args.slice(1)),
    ["batch_search", "quick_outline", "read_slices", "run_checks"],
  );
  assert.match(fs.readFileSync(rules, "utf8"), /mcp__agent-fast__run_checks/);
  assert.equal(doctor().healthy, true);

  const native = run("install");
  assert.equal(native.deliveryMode, "plugin");
  const nativeText = fs.readFileSync(file, "utf8");
  assert.match(nativeText, /# keep comment/);
  assert.match(nativeText, /!!js process\.env\.FOREIGN # keep/);
  assert.doesNotMatch(nativeText, /agent-fast-mcp/);
  const nativeRows = parse(nativeText, { logLevel: "silent" });
  assert.equal(nativeRows.length, 2);
  const nativeRow = nativeRows.find(r => r.insert?.[0]?.id === "agent-fast-dsh");
  assert.ok(nativeRow);
  assert.equal(nativeRow.insert[0].name, "./agent-fast/dsh-plugin.mjs");
  assert.deepEqual(fs.readFileSync(pluginFile), fs.readFileSync(DSH_PLUGIN_BIN));
  const nativeRules = fs.readFileSync(rules, "utf8");
  assert.match(nativeRules, /`run_checks`/);
  assert.doesNotMatch(nativeRules, /mcp__agent-fast__/);
  assert.equal(doctor().healthy, true);

  fs.appendFileSync(pluginFile, "\n// stale\n");
  const stale = doctor();
  assert.equal(stale.healthy, false);
  assert.match(stale.warnings.join(" "), /out of date/);
  assert.equal(run("install").changes.length, 1);
  assert.deepEqual(fs.readFileSync(pluginFile), fs.readFileSync(DSH_PLUGIN_BIN));
  assert.equal(doctor().healthy, true);

  // Both managed rows present (legacy leftover alongside native).
  const mixed = [
    "# keep comment",
    "- id: foreign",
    "  config:",
    "    value: !!js process.env.FOREIGN # keep",
    "- " + JSON.stringify({ insert: legacy.insert }),
    "- " + JSON.stringify(nativeRow),
    "",
  ].join("\n");
  fs.writeFileSync(file, mixed);
  const leftover = doctor();
  assert.equal(leftover.healthy, false);
  assert.match(leftover.warnings.join(" "), /Legacy agent-fast MCP/);
  assert.equal(run("install").changes.length, 1);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /agent-fast-mcp/);
  assert.equal(doctor().healthy, true);

  const un = run("uninstall");
  assert.equal(un.status, "uninstalled");
  assert.ok(!fs.existsSync(pluginFile));
  const after = fs.readFileSync(file, "utf8");
  assert.match(after, /# keep comment/);
  assert.match(after, /!!js process\.env\.FOREIGN # keep/);
  assert.doesNotMatch(after, /agent-fast/);
  assert.equal(fs.readFileSync(rules, "utf8"), "# user rules\n");
});

test("DSH detects and repairs missing or stale rules and removes orphaned rules", (t) => {
  const home = makeTempDir("agent-fast-dsh-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home };
  const rules = path.join(home, "AGENTS.md");
  const patch = path.join(home, "cordis.patch.yml");
  function run(action) {
    const args = action === "doctor" ? [] : ["--targets", "dsh"];
    const res = runNode(CLI_BIN, [action, ...args, "--json"], { env });
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout);
    return (result.hosts ?? result.outcomes).find(h => h.host === "dsh");
  }
  run("install");
  const originalPatch = fs.readFileSync(patch, "utf8");
  const originalRules = fs.readFileSync(rules, "utf8");
  for (const input of ["", originalRules.replace("batch_search", "old_search")]) {
    fs.writeFileSync(rules, input);
    const report = run("doctor");
    assert.equal(report.healthy, false);
    assert.match(report.warnings.join(" "), /routing/);
    assert.equal(run("install").changes.length, 1);
    assert.equal(fs.readFileSync(rules, "utf8"), originalRules);
    assert.equal(fs.readFileSync(patch, "utf8"), originalPatch);
  }
  fs.appendFileSync(rules, "# My later instructions\n");
  fs.writeFileSync(patch, "[]\n");
  assert.equal(run("doctor").healthy, false);
  assert.equal(run("uninstall").status, "uninstalled");
  assert.equal(fs.readFileSync(rules, "utf8"), "# My later instructions\n");
  const broken = "<!-- agent-fast:dsh:start -->\n# Not safe to replace";
  fs.writeFileSync(rules, broken);
  const res = runNode(CLI_BIN, ["install", "--targets", "dsh"], { env });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Ambiguous/);
  assert.equal(fs.readFileSync(patch, "utf8"), "[]\n");
  assert.equal(fs.readFileSync(rules, "utf8"), broken);
});

test("DSH refuses malformed patches and conflicting registrations without overwriting them", (t) => {
  const home = makeTempDir("agent-fast-dsh-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home };
  const file = path.join(home, "cordis.patch.yml");
  for (const original of [
    "- insert: [broken",
    "servers: {}",
    "- id: mcp\n  config:\n    servers:\n      agent-fast: {command: custom}\n",
    "- insert:\n    - id: agent-fast-mcp\n      name: user-plugin\n",
    "- insert:\n    - id: agent-fast-dsh\n      name: user-plugin\n",
    "- insert:\n    - id: agent-fast-dsh\n      name: ./agent-fast/dsh-plugin.mjs\n      config:\n        profile: custom\n        snapshot: true\n        interceptPwsh: false\n",
    "- insert:\n    - id: agent-fast-dsh\n      name: ./agent-fast/dsh-plugin.mjs\n      config:\n        profile: default\n        snapshot: true\n        interceptPwsh: false\n- insert:\n    - id: agent-fast-dsh\n      name: ./agent-fast/dsh-plugin.mjs\n      config:\n        profile: default\n        snapshot: true\n        interceptPwsh: false\n",
  ]) {
    fs.writeFileSync(file, original);
    for (const action of ["install", "uninstall"]) {
      const res = runNode(CLI_BIN, [action, "--targets", "dsh"], { env });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /No changes made/);
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
  }
  const doctor = runNode(CLI_BIN, ["doctor", "--json"], { env });
  const dsh = JSON.parse(doctor.stdout).hosts.find(h => h.host === "dsh");
  assert.equal(dsh.healthy, false);
  assert.match(dsh.warnings[0], /Conflicting/);
});

test("DSH plugin pure helpers cover config, tool schema mapping, cwd defaults and snapshot dedupe", async () => {
  const plugin = await import(pathToFileURL(DSH_PLUGIN_BIN).href);
  assert.equal(plugin.name, "agent-fast-dsh");

  const readonly = plugin.resolveDshPluginConfig({
    profile: "readonly",
    snapshot: false,
    interceptPwsh: true,
  });
  assert.equal(readonly.profile, "readonly");
  assert.deepEqual(readonly.tools, ["batch_search", "quick_outline", "read_slices"]);
  assert.equal(readonly.snapshot, false);
  assert.equal(readonly.interceptPwsh, true);
  assert.deepEqual(readonly.warnings, []);

  const invalid = plugin.resolveDshPluginConfig({ profile: "nope", snapshot: "yes" });
  assert.equal(invalid.profile, "default");
  assert.equal(invalid.tools.length, 4);
  assert.ok(invalid.warnings.length >= 1);

  const built = plugin.buildDshToolDefinitions({ profile: "default" });
  assert.deepEqual(built.config.tools, [
    "batch_search",
    "quick_outline",
    "read_slices",
    "run_checks",
  ]);
  assert.deepEqual(built.definitions.map(d => d.name), built.config.tools);
  for (const definition of built.definitions) {
    assert.equal(definition.parameters.type, "object");
    assert.equal(definition.parameters.properties.cwd.type, "string");
    assert.equal(definition.output.schema.type, "object");
    assert.deepEqual(Object.keys(definition.output.schema.properties), ["text"]);
    assert.match(definition.description, /pwsh/);
    assert.deepEqual(definition.output.render({}, { text: "ok" }), [{ type: "text", text: "ok" }]);
  }
  const full = plugin.buildDshToolDefinitions({ profile: "full" });
  assert.ok(full.definitions.some(d => d.name === "apply_edits"));

  const ws = path.join(os.tmpdir(), "agent-fast-ws");
  const other = path.join(os.tmpdir(), "agent-fast-other");
  assert.deepEqual(plugin.resolvePluginCwd(undefined, ws), { ok: true, cwd: ws });
  assert.deepEqual(plugin.resolvePluginCwd(other, ws), { ok: true, cwd: other });
  assert.deepEqual(plugin.resolvePluginCwd("sub", ws), {
    ok: true,
    cwd: path.resolve(ws, "sub"),
  });
  assert.equal(plugin.resolvePluginCwd(undefined, undefined).ok, false);
  assert.equal(plugin.resolvePluginCwd(42, ws).ok, false);

  const message = plugin.buildSnapshotUserMessage(
    "[agent-fast startup snapshot] Workspace: X",
    "fixed-id",
  );
  assert.deepEqual(message, {
    id: "fixed-id",
    role: "user",
    content: [{ type: "text", text: "[agent-fast startup snapshot] Workspace: X" }],
    source: { kind: "agent-fast-snapshot" },
  });
  assert.equal(
    plugin.hasSnapshotMessage([
      { type: "user/message", data: { source: { kind: "user" } } },
      { type: "user/message", data: message },
    ]),
    true,
  );
  assert.equal(
    plugin.hasSnapshotMessage([{ type: "user/message", data: { source: { kind: "user" } } }]),
    false,
  );
  assert.equal(plugin.hasSnapshotMessage([{ type: "turn/start", data: { turn: 1 } }]), false);

  const empty = makeTempDir("agent-fast-empty-ws-");
  try {
    assert.equal(await plugin.isSnapshotWorkspaceEligible(empty), false);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
  assert.equal(await plugin.isSnapshotWorkspaceEligible(REPO_ROOT), true);
  assert.equal(await plugin.isSnapshotWorkspaceEligible(""), false);
  const fakeHome = makeTempDir("agent-fast-dsh-home-");
  try {
    fs.writeFileSync(path.join(fakeHome, "notes.txt"), "x");
    assert.equal(
      await plugin.isSnapshotWorkspaceEligible(fakeHome, {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
      }),
      false,
    );
    assert.equal(await plugin.isSnapshotWorkspaceEligible(path.parse(fakeHome).root), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }

  const batch = built.definitions.find(d => d.name === "batch_search");
  const result = await batch.execute(
    { queries: [{ type: "text", pattern: "resolveToolsForHost", path: "src/core" }] },
    { agent: { session: { header: { cwd: REPO_ROOT } } } },
  );
  assert.equal(typeof result.text, "string");
  assert.match(result.text, /budget\.ts/);
  await assert.rejects(
    batch.execute({ queries: [{ type: "text", pattern: "x" }] }, { agent: { session: {} } }),
    /cwd/,
  );

  const registered = [];
  const listeners = new Map();
  const mockCtx = {
    tools: {
      register(tool) {
        registered.push(tool.name);
        return () => {};
      },
    },
    effect(fn) {
      return fn();
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => {};
    },
    logger: { warn() {} },
  };
  plugin.apply(mockCtx, { profile: "default", snapshot: true });
  assert.deepEqual(registered, [
    "batch_search",
    "quick_outline",
    "read_slices",
    "run_checks",
  ]);
  assert.equal(typeof listeners.get("agent/pre-step"), "function");
});

test("DSH pwsh classifier allows only conservative read-only exploration commands", async () => {
  const plugin = await import(pathToFileURL(DSH_PLUGIN_BIN).href);
  const classify = plugin.classifyPwshCommand;
  assert.equal(typeof classify, "function");

  const expectFast = (command, expectedPlan) => {
    const result = classify(command);
    assert.equal(result.kind, "fastpath", `${command} => ${JSON.stringify(result)}`);
    assert.deepEqual(result.plan, expectedPlan, command);
  };
  expectFast("Get-ChildItem -Name", { kind: "list", path: "." });
  expectFast("ls -Name", { kind: "list", path: "." });
  expectFast("dir src -Name", { kind: "list", path: "src" });
  expectFast("Get-ChildItem -Path src -Name", { kind: "list", path: "src" });
  expectFast("Get-ChildItem src/adapters -Name", { kind: "list", path: "src/adapters" });
  expectFast("Get-Content package.json", { kind: "read", path: "package.json" });
  expectFast('Get-Content -Path "src/core/budget.ts" -TotalCount 20', {
    kind: "read",
    path: "src/core/budget.ts",
    first: 20,
  });
  expectFast("cat README.md -First 5", { kind: "read", path: "README.md", first: 5 });
  expectFast("type README.md -Head 5", { kind: "read", path: "README.md", first: 5 });
  expectFast("Get-Content src/core/budget.ts -Tail 10", {
    kind: "read",
    path: "src/core/budget.ts",
    tail: 10,
  });
  expectFast("Get-Content src/core/budget.ts -Last 10", {
    kind: "read",
    path: "src/core/budget.ts",
    tail: 10,
  });
  expectFast("git status", {
    kind: "git",
    command: "git status",
    args: ["status"],
  });
  expectFast("git status --short", {
    kind: "git",
    command: "git status --short",
    args: ["status", "--short"],
  });
  expectFast("git log -n 5 --oneline", {
    kind: "git",
    command: "git log -n 5 --oneline",
    args: ["log", "-n", "5", "--oneline"],
  });
  expectFast("git grep resolveToolsForHost src", {
    kind: "git",
    command: "git grep resolveToolsForHost src",
    args: ["grep", "resolveToolsForHost", "src"],
  });
  expectFast("git diff --stat", {
    kind: "git",
    command: "git diff --stat",
    args: ["diff", "--stat"],
  });

  const negatives = [
    ["", /empty/i],
    ["Get-ChildItem", /-Name|table/i],
    ["Get-ChildItem src/adapters", /-Name|table/i],
    ["ls", /-Name|table/i],
    ["dir src", /-Name|table/i],
    ["Get-ChildItem -Name -Force", /unsupported flag/i],
    ["Get-ChildItem -Name -File", /unsupported flag/i],
    ["Get-ChildItem -Name -Directory", /unsupported flag/i],
    ["Get-ChildItem -Name -Recurse", /unsupported flag/i],
    ["Get-ChildItem -Recurse -File -Name", /unsupported flag/i],
    ["Get-ChildItem -Path src -Filter *.ts -Name", /unsupported flag/i],
    ["Select-String -Pattern foo -Path src", /byte-faithful|allowlist/i],
    ["Select-String resolveToolsForHost src/core", /byte-faithful|allowlist/i],
    ["rg resolveToolsForHost src", /byte-faithful|allowlist/i],
    ["rg -n foo src", /byte-faithful|allowlist/i],
    ["Get-ChildItem | Select-Object Name", /pipeline/i],
    ["Get-Content package.json | Select-String foo", /pipeline/i],
    ["Get-ChildItem | Where-Object { $_.Name }", /pipeline/i],
    ["Get-Content package.json > out.txt", /redirection/i],
    ["Get-ChildItem 2>$null", /variable|redirection/i],
    ["$x = Get-ChildItem", /variable|assignment/i],
    ["Get-ChildItem; git status", /multiple statements/i],
    ["git status && git log", /chaining/i],
    ["Get-ChildItem\nGet-Content package.json", /multiple statements|line break/i],
    ["Invoke-WebRequest http://example.com", /not in the byte-faithful read-only allowlist/i],
    ["Remove-Item package.json", /not in the byte-faithful read-only allowlist/i],
    ["Set-Content a.txt b", /not in the byte-faithful read-only allowlist/i],
    ["New-Item -ItemType File x", /not in the byte-faithful read-only allowlist/i],
    ["Out-File out.txt", /not in the byte-faithful read-only allowlist/i],
    ["Start-Process node", /not in the byte-faithful read-only allowlist/i],
    ["Move-Item a b", /not in the byte-faithful read-only allowlist/i],
    ["Copy-Item a b", /not in the byte-faithful read-only allowlist/i],
    ["node script.js", /not in the byte-faithful read-only allowlist/i],
    ["npm test", /not in the byte-faithful read-only allowlist/i],
    ["Get-Content package.json -Raw", /unsupported flag/i],
    ["Get-Content package.json -Encoding UTF8", /unsupported flag/i],
    ["Get-Content a.txt b.txt", /multiple paths/i],
    ["Get-Content src/*.ts", /wildcard/i],
    ["Get-Content ~/notes.txt", /home-directory/i],
    ["Get-ChildItem -Path src -Name # comment", /comment|ambiguity|metachar/i],
    ["Get-ChildItem (Get-Location) -Name", /parenthesized/i],
    ['Get-Content "unterminated', /unterminated/i],
    ["Get-Content 'a'b", /ambiguous|mixed/i],
    ['Get-Content "C:\\a\\$env:USERNAME"', /variable/i],
    ["Get-Content package.json -First 2 -Tail 2", /both -First|both/i],
    ["git commit -m x", /not in the fast-path allowlist/i],
    ["git push", /not in the fast-path allowlist/i],
    ["git -c core.foo=bar status", /assignment|git global/i],
  ];
  for (const [command, pattern] of negatives) {
    const result = classify(command);
    assert.equal(result.kind, "passthrough", `${JSON.stringify(command)} => ${JSON.stringify(result)}`);
    assert.match(result.reason, pattern, JSON.stringify(command));
  }
});

test("DSH tools/execute pwsh fast path returns byte-faithful foreground output and falls back safely", async (t) => {
  const plugin = await import(pathToFileURL(DSH_PLUGIN_BIN).href);
  const EOL = process.platform === "win32" ? "\r\n" : "\n";
  const registered = [];
  const listeners = new Map();
  const warnings = [];
  const mockCtx = {
    tools: {
      register(tool) {
        registered.push(tool.name);
        return () => {};
      },
    },
    effect(fn) {
      return fn();
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => {};
    },
    logger: { warn(message) { warnings.push(String(message)); } },
  };
  plugin.apply(mockCtx, { profile: "default", snapshot: false, interceptPwsh: true });
  assert.deepEqual(registered, ["batch_search", "quick_outline", "read_slices", "run_checks"]);
  const listener = listeners.get("tools/execute");
  assert.equal(typeof listener, "function");

  const workspace = makeTempDir("agent-fast-fastpath-ws-");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const w = (rel, content) => fs.writeFileSync(path.join(workspace, rel), content);
  w("lf.txt", "line1\nline2\nline3\n");
  w("crlf.txt", "a\r\nb\r\nc\r\n");
  w("noeol.txt", "x\ny");
  w("empty.txt", "");
  w("trailingblank.txt", "a\n\n");
  w("blankonly.txt", "\n");
  w("one.txt", "one");
  w("utf8bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo\nwörld\n", "utf8")]));
  w("utf16le.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("alpha\nbeta\n", "utf16le")]));
  w("utf8nonbom.txt", Buffer.from("中文\nline2\n", "utf8"));
  w("gbk.txt", Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a]));
  w("big.txt", "a".repeat(1_100_000));
  fs.mkdirSync(path.join(workspace, "dir", "sub"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "dir", "adir"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "dir", "zdir"), { recursive: true });
  w("dir/zfile.txt", "z");
  w("dir/afile.txt", "a");
  w("dir/.dot", "d");
  const hiddenAttrFile = path.join(workspace, "dir", "hiddenattr.txt");
  w("dir/hiddenattr.txt", "h");
  let windowsHiddenOk = process.platform !== "win32";
  if (process.platform === "win32") {
    const hiddenResult = spawnSync("attrib", ["+H", hiddenAttrFile]);
    windowsHiddenOk = hiddenResult.status === 0;
  }

  const outsideFile = path.join(os.tmpdir(), `agent-fast-outside-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(outsideFile, "outside secret");
  t.after(() => fs.rmSync(outsideFile, { force: true }));

  const mkExec = (command, extra = {}) => ({
    name: "pwsh",
    arguments: {
      description: "Read-only exploration probe",
      command,
      ...(extra.args ?? {}),
    },
    agent: { session: { header: { cwd: extra.cwd ?? REPO_ROOT } } },
    signal: extra.signal ?? new AbortController().signal,
  });
  const nextResult = { isError: false, value: { passthrough: true }, content: [{ type: "text", text: "next" }] };
  let nextCalls = 0;
  const next = async () => {
    nextCalls += 1;
    return nextResult;
  };

  const assertForeground = (result, extra = {}) => {
    assert.equal(result.isError, false);
    const value = result.value;
    assert.deepEqual(Object.keys(value).sort(), [
      "aborted",
      "cwd",
      "exitCode",
      "kind",
      "signal",
      "stderr",
      "stdout",
      "timedOut",
      "timeoutMs",
    ]);
    assert.equal(value.kind, "foreground");
    assert.equal(value.cwd, extra.cwd ?? REPO_ROOT);
    assert.equal(value.exitCode, extra.exitCode === undefined ? 0 : extra.exitCode);
    assert.equal(value.signal, extra.signal ?? null);
    assert.equal(value.timedOut, false);
    assert.equal(value.aborted, false);
    assert.equal(typeof value.timeoutMs, "number");
    assert.equal(typeof value.stdout.text, "string");
    assert.equal(value.stdout.truncated, false);
    assert.deepEqual(value.stderr, { text: extra.stderrText ?? "", truncated: false });
    return value;
  };

  const expectRead = async (command, expected, cwd = workspace) => {
    const before = nextCalls;
    const result = await listener(mkExec(command, { cwd }), next);
    assert.equal(nextCalls, before, `${command} must stay on the fast path`);
    const value = assertForeground(result, { cwd });
    assert.equal(value.stdout.text, expected, command);
    assert.doesNotMatch(value.stdout.text, /^## /m);
    assert.doesNotMatch(value.stdout.text, /^--- L\d/m);
  };

  // Live verification case: Get-ChildItem -Name must be raw names only, no headers or slashes.
  if (windowsHiddenOk) {
    const adaptersDir = path.join(REPO_ROOT, "src", "adapters");
    const rawAdapters = fs.readdirSync(adaptersDir, { withFileTypes: true });
    const orderedAdapters = [
      ...rawAdapters.filter((entry) => entry.isDirectory()),
      ...rawAdapters.filter((entry) => !entry.isDirectory()),
    ];
    let before = nextCalls;
    let result = await listener(mkExec("Get-ChildItem src/adapters -Name"), next);
    assert.equal(nextCalls, before);
    let value = assertForeground(result);
    assert.equal(
      value.stdout.text,
      orderedAdapters.map((entry) => `${entry.name}${EOL}`).join(""),
    );
    assert.doesNotMatch(value.stdout.text, /## Query|# Slice|src\/adapters\//);

    // Ordering/hidden behavior matches real PowerShell: directories first in
    // provider order, names only (no trailing slash), dotfiles visible on
    // Windows, Hidden-attribute entries excluded.
    const rawDir = fs.readdirSync(path.join(workspace, "dir"), { withFileTypes: true });
    const visibleDir = process.platform === "win32"
      ? rawDir.filter((entry) => !(entry.name === "hiddenattr.txt" && windowsHiddenOk))
      : rawDir.filter((entry) => !entry.name.startsWith("."));
    const orderedDir = [
      ...visibleDir.filter((entry) => entry.isDirectory()),
      ...visibleDir.filter((entry) => !entry.isDirectory()),
    ];
    before = nextCalls;
    result = await listener(mkExec("Get-ChildItem dir -Name", { cwd: workspace }), next);
    assert.equal(nextCalls, before);
    value = assertForeground(result, { cwd: workspace });
    assert.equal(value.stdout.text, orderedDir.map((entry) => `${entry.name}${EOL}`).join(""));
    assert.doesNotMatch(value.stdout.text, /\/\r?\n/);
  }

  // Real Get-Content line/encoding behavior (matches PowerShell output, no slice headers).
  await expectRead("Get-Content lf.txt", `line1${EOL}line2${EOL}line3${EOL}`);
  await expectRead("Get-Content crlf.txt", `a${EOL}b${EOL}c${EOL}`);
  await expectRead("Get-Content noeol.txt", `x${EOL}y${EOL}`);
  await expectRead("Get-Content empty.txt", "");
  await expectRead("Get-Content trailingblank.txt", `a${EOL}${EOL}`);
  await expectRead("Get-Content blankonly.txt", EOL);
  await expectRead("Get-Content one.txt", `one${EOL}`);
  await expectRead("Get-Content utf8bom.txt", `héllo${EOL}wörld${EOL}`);
  await expectRead("Get-Content utf16le.txt", `alpha${EOL}beta${EOL}`);
  await expectRead("Get-Content utf8nonbom.txt", `中文${EOL}line2${EOL}`);
  await expectRead("Get-Content lf.txt -TotalCount 2", `line1${EOL}line2${EOL}`);
  await expectRead("Get-Content lf.txt -First 2", `line1${EOL}line2${EOL}`);
  await expectRead("Get-Content lf.txt -Head 2", `line1${EOL}line2${EOL}`);
  await expectRead("Get-Content lf.txt -Tail 2", `line2${EOL}line3${EOL}`);
  await expectRead("Get-Content lf.txt -Last 2", `line2${EOL}line3${EOL}`);
  await expectRead("Get-Content noeol.txt -Tail 2", `x${EOL}y${EOL}`);
  await expectRead("Get-Content trailingblank.txt -Tail 1", EOL);
  await expectRead("Get-Content one.txt -Tail 5", `one${EOL}`);
  await expectRead("cat lf.txt -First 2", `line1${EOL}line2${EOL}`);
  await expectRead("type crlf.txt -Tail 2", `b${EOL}c${EOL}`);

  const pkgText = fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8");
  const pkgLines = (() => {
    const lines = pkgText.split(/\r\n|\n|\r/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  })();
  await expectRead(
    "Get-Content package.json -TotalCount 5",
    pkgLines.slice(0, 5).map((line) => `${line}${EOL}`).join(""),
    REPO_ROOT,
  );
  await expectRead(
    "Get-Content package.json -Tail 3",
    pkgLines.slice(-3).map((line) => `${line}${EOL}`).join(""),
    REPO_ROOT,
  );

  // git: direct argv execution returns real stdout/stderr/exit code without batch_search headers.
  const gitLog = spawnSync("git", ["log", "--oneline", "-1"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (gitLog.status === 0) {
    let before = nextCalls;
    let result = await listener(mkExec("git log --oneline -1"), next);
    assert.equal(nextCalls, before, "git log must stay on the fast path");
    let value = assertForeground(result);
    assert.equal(value.stdout.text, gitLog.stdout);
    assert.equal(value.stderr.text, "");
    assert.doesNotMatch(value.stdout.text, /## Query/);

    const gitStatus = spawnSync("git", ["status", "--short"], { cwd: REPO_ROOT, encoding: "utf8" });
    before = nextCalls;
    result = await listener(mkExec("git status --short"), next);
    assert.equal(nextCalls, before);
    value = assertForeground(result);
    assert.equal(value.stdout.text, gitStatus.stdout);
    assert.doesNotMatch(value.stdout.text, /## Query/);

    before = nextCalls;
    result = await listener(mkExec("git grep definitely-not-found-token-xyz src"), next);
    assert.equal(nextCalls, before, "nonzero git exit must be returned faithfully, not fallback");
    value = assertForeground(result, { exitCode: 1 });
    assert.equal(value.stdout.text, "");
    assert.equal(value.stderr.text, "");
  }

  // Unsupported forms and failures always call next().
  for (const [command, cwd] of [
    ["Get-ChildItem src/adapters", REPO_ROOT],
    ["Get-ChildItem dir -Name -Force", workspace],
    ["Get-ChildItem | Select-Object Name", REPO_ROOT],
    ["Select-String -Pattern foo -Path src", REPO_ROOT],
    ["rg -n foo src", REPO_ROOT],
    ["$x = Get-ChildItem", REPO_ROOT],
    ["Remove-Item package.json", REPO_ROOT],
    ["node script.js", REPO_ROOT],
    ["Get-ChildItem; git status", REPO_ROOT],
    ["Get-Content does-not-exist-xyz.txt", REPO_ROOT],
    [`Get-Content "${outsideFile}"`, REPO_ROOT],
    ["Get-Content gbk.txt", workspace],
    ["Get-Content big.txt", workspace],
  ]) {
    const prev = nextCalls;
    const response = await listener(mkExec(command, { cwd }), next);
    assert.equal(nextCalls, prev + 1, `${command} must call next()`);
    assert.equal(response, nextResult, `${command} must return the passthrough result`);
  }

  for (const extra of [
    { args: { run_in_background: true } },
    { args: { sandbox_permissions: "danger-full-access", justification: "need wider access" } },
    { args: { timeoutMs: 0 } },
    { args: { description: "" } },
    { args: { workdir: ".." } },
    { cwd: REPO_ROOT, args: { command: 42 } },
  ]) {
    const prev = nextCalls;
    const response = await listener(mkExec("Get-Content package.json", extra), next);
    assert.equal(nextCalls, prev + 1, JSON.stringify(extra));
    assert.equal(response, nextResult);
  }

  const aborted = new AbortController();
  aborted.abort();
  let before = nextCalls;
  const abortResponse = await listener(mkExec("Get-Content package.json", { signal: aborted.signal }), next);
  assert.equal(nextCalls, before + 1);
  assert.equal(abortResponse, nextResult);

  // interceptPwsh=false must not register a tools/execute listener at all.
  const listenersOff = new Map();
  plugin.apply(
    {
      tools: { register: () => () => {} },
      effect: (fn) => fn(),
      on(event, fn) {
        listenersOff.set(event, fn);
        return () => {};
      },
      logger: { warn() {} },
    },
    { profile: "default", snapshot: false, interceptPwsh: false },
  );
  assert.equal(listenersOff.has("tools/execute"), false);

  // In-memory hit/fallback counters are exposed by the interceptor factory.
  const direct = plugin.createPwshFastPathInterceptor();
  await direct.listener(mkExec("Get-Content lf.txt", { cwd: workspace }), next);
  await direct.listener(mkExec("Select-String -Pattern foo -Path src"), next);
  assert.equal(direct.stats.pwshCalls, 2);
  assert.equal(direct.stats.hits, 1);
  assert.equal(direct.stats.fallbacks, 1);
  assert.equal(direct.stats.fastPathByPlan.read, 1);
  assert.match(Object.keys(direct.stats.fallbackByReason).join(" "), /classifier/);
  assert.ok(warnings.length >= 0);
});

test("DSH adapter writes the interceptPwsh switch into the native row", (t) => {
  const home = makeTempDir("agent-fast-dsh-pwsh-switch-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: path.join(home, "dsh") };
  const runJson = (args) => {
    const res = runNode(CLI_BIN, args, { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const patch = path.join(home, "dsh", "cordis.patch.yml");
  const installedConfig = () => parse(fs.readFileSync(patch, "utf8"))[0].insert[0].config;

  const first = runJson(["install", "--targets", "dsh", "--json"]).outcomes[0];
  assert.equal(first.status, "installed");
  assert.equal(installedConfig().interceptPwsh, true);
  let doctor = runJson(["doctor", "--json"]).hosts.find(h => h.host === "dsh");
  assert.equal(doctor.healthy, true);
  assert.match(doctor.details.join("\n"), /pwsh read-only fast path: enabled/);

  const disabled = runJson([
    "install",
    "--targets",
    "dsh",
    "--dsh-intercept-pwsh",
    "false",
    "--json",
  ]).outcomes[0];
  assert.equal(disabled.status, "installed");
  assert.equal(disabled.changes.length, 1);
  assert.equal(installedConfig().interceptPwsh, false);
  doctor = runJson(["doctor", "--json"]).hosts.find(h => h.host === "dsh");
  assert.equal(doctor.healthy, true);
  assert.match(doctor.details.join("\n"), /pwsh read-only fast path: disabled/);

  const idempotent = runJson(["install", "--targets", "dsh", "--dsh-intercept-pwsh=false", "--json"]).outcomes[0];
  assert.deepEqual(idempotent.changes, []);

  const reenabled = runJson(["install", "--targets", "dsh", "--json"]).outcomes[0];
  assert.equal(reenabled.status, "installed");
  assert.equal(installedConfig().interceptPwsh, true);
});

test("DSH usage analyzer reads multi-frame zstd logs, survives corrupted frames, and reports categories", (t) => {
  if (typeof zlib.zstdCompressSync !== "function" || typeof zlib.zstdDecompressSync !== "function") {
    t.skip("Node runtime has no zstd sync API (requires Node 22.15+ or 24+)");
    return;
  }
  const home = makeTempDir("agent-fast-dsh-usage-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dshHome = path.join(home, "dsh");
  const sessionsRoot = path.join(dshHome, "sessions");
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: dshHome };
  const encodeEvents = (events) =>
    Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  const frame = (events) => zlib.zstdCompressSync(encodeEvents(events));
  const writeSession = (id, bytes, mtimeIso) => {
    const dir = path.join(sessionsRoot, "--D-ws--", id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "session.v4.jsonl.zstd");
    fs.writeFileSync(file, bytes);
    const mtime = new Date(mtimeIso);
    fs.utimesSync(file, mtime, mtime);
    return file;
  };

  const s1Frame1 = frame([
    { type: "session", version: 4, id: "s1", createdAt: 1000, cwd: "D:\\ws" },
    {
      type: "user/message",
      time: 1100,
      data: {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "[agent-fast startup snapshot]" }],
        source: { kind: "agent-fast-snapshot" },
      },
    },
    { type: "session/title", time: 1200, data: { title: "usage test session" } },
    {
      type: "request/header",
      time: 1300,
      data: {
        header: {
          config: { model: "deepseek-v4-flash" },
          tools: [
            { name: "apply_patch" },
            { name: "batch_search" },
            { name: "quick_outline" },
            { name: "pwsh" },
            { name: "read_slices" },
            { name: "run_checks" },
          ],
        },
      },
    },
  ]);
  const s1Frame2 = frame([
    {
      type: "tool/call",
      time: 2000,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({ description: "read", command: "Get-Content package.json" }),
      },
    },
    {
      type: "tool/call",
      time: 2100,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({
          description: "pipe",
          command: "Get-ChildItem | Select-Object Name",
        }),
      },
    },
    {
      type: "tool/call",
      time: 2200,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({ description: "node", command: "node script.js" }),
      },
    },
    {
      type: "tool/call",
      time: 2300,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({
          description: "asar",
          command: "node .orca-inspect/asar.cjs cat app.asar",
        }),
      },
    },
    {
      type: "tool/call",
      time: 2400,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({ description: "write", command: "Remove-Item x" }),
      },
    },
    { type: "tool/call", time: 2500, data: { name: "batch_search", arguments: "{}" } },
    { type: "tool/result", time: 2600, data: { message: { isError: true } } },
    { type: "job/settled", time: 2700, data: { startedAt: 1000, finishedAt: 1500 } },
    {
      type: "assistant/message",
      time: 3000,
      data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 17 } },
    },
    {
      type: "assistant/message",
      time: 4000,
      data: { usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 1, totalTokens: 31 } },
    },
    { type: "turn/end", time: 6000, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  writeSession("s1", Buffer.concat([s1Frame1, s1Frame2]), "2026-01-02T00:00:00Z");

  const s2Frame1 = frame([
    { type: "session", version: 4, id: "s2", createdAt: 5000, cwd: "D:\\ws2" },
    {
      type: "user/message",
      time: 5100,
      data: {
        id: "m2",
        role: "user",
        content: [{ type: "text", text: "[agent-fast startup snapshot]" }],
        source: { kind: "agent-fast-snapshot" },
      },
    },
  ]);
  const corruptFrame = Buffer.from([
    0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff, 0xff, 0x00, 0x01, 0x02, 0x03,
  ]);
  const s2Frame3 = frame([
    { type: "request/header", time: 5200, data: { header: { config: { model: "deepseek-flash" }, tools: [{ name: "pwsh" }] } } },
    {
      type: "tool/call",
      time: 5300,
      data: {
        name: "pwsh",
        arguments: JSON.stringify({ description: "list", command: "Get-ChildItem" }),
      },
    },
  ]);
  writeSession("s2", Buffer.concat([s2Frame1, corruptFrame, s2Frame3]), "2026-01-03T00:00:00Z");

  writeSession("s0", Buffer.from("not a zstd session log"), "2026-01-01T00:00:00Z");

  const res = runNode(CLI_BIN, ["doctor", "--dsh-usage", "--json", "--sessions", "5"], { env });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.exists, true);
  assert.equal(report.sessionsDir, path.resolve(sessionsRoot));
  assert.equal(report.sessions.length, 3);

  const s1 = report.sessions.find((s) => s.sessionId === "s1");
  assert.ok(s1);
  assert.equal(s1.ok, true);
  assert.equal(s1.cwd, "D:\\ws");
  assert.equal(s1.title, "usage test session");
  assert.equal(s1.model, "deepseek-v4-flash");
  assert.equal(s1.toolCatalogSize, 6);
  assert.deepEqual(s1.agentFastTools.native, ["batch_search", "quick_outline", "read_slices", "run_checks"]);
  assert.equal(s1.snapshotInjected, true);
  assert.equal(s1.snapshotCount, 1);
  assert.equal(s1.toolCalls.pwsh, 5);
  assert.equal(s1.toolCalls.batch_search, 1);
  assert.deepEqual(s1.toolCallGroups, { agentFastNative: 1, agentFastMcp: 0, pwsh: 5, other: 0 });
  assert.equal(s1.toolErrors, 1);
  assert.deepEqual(s1.pwshCategories, {
    asar: 1,
    "node-script": 1,
    "readonly-explore": 2,
    other: 1,
  });
  assert.deepEqual(s1.pwshClassifier, { fastpath: 1, passthrough: 4 });
  const fastCommand = s1.pwshCommands.find((c) => c.command === "Get-Content package.json");
  assert.equal(fastCommand.classifier, "fastpath");
  assert.equal(fastCommand.planKind, "read");
  assert.equal(fastCommand.category, "readonly-explore");
  assert.equal(s1.elapsedMs, 5000);
  assert.equal(s1.jobElapsedMs, 500);
  assert.deepEqual(s1.usage, {
    inputTokens: 30,
    outputTokens: 12,
    cacheReadTokens: 5,
    cacheWriteTokens: 1,
    totalTokens: 48,
    events: 2,
  });
  assert.equal(s1.frames, 2);
  assert.equal(s1.corruptedFrames, 0);

  const s2 = report.sessions.find((s) => s.sessionId === "s2");
  assert.ok(s2);
  assert.equal(s2.ok, true);
  assert.equal(s2.snapshotCount, 1);
  assert.equal(s2.toolCalls.pwsh, 1);
  assert.ok(s2.frames >= 2, `expected recovered frames, got ${s2.frames}`);
  assert.ok(s2.corruptedFrames >= 1, "corrupted middle frame should be counted and skipped");
  assert.match(s2.decompressErrors.join(" "), /offset/);

  const s0 = report.sessions.find((s) => s.file.includes("s0"));
  assert.ok(s0);
  assert.equal(s0.ok, false);
  assert.match(s0.error, /malformed|no readable|zstd|frame/i);
  assert.equal(report.totals.sessions, 3);
  assert.equal(report.totals.okSessions, 2);
  assert.equal(report.totals.withSnapshot, 2);
  assert.equal(report.totals.toolCalls.pwsh, 6);
  assert.equal(report.totals.usage.totalTokens, 48);

  const textRes = runNode(CLI_BIN, ["doctor", "--dsh-usage", "--sessions", "5"], { env });
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /DSH usage/);
  assert.match(textRes.stdout, /snapshot: yes \(count=1\)/);
  assert.match(textRes.stdout, /readonly-explore=2/);
  assert.match(textRes.stdout, /corrupted frames skipped: 1/);
  assert.match(textRes.stdout, /\[unreadable\]/);
  assert.match(textRes.stdout, /fastpath:read/);

  const limited = JSON.parse(
    runNode(CLI_BIN, ["doctor", "--dsh-usage", "--json", "--sessions", "1"], { env }).stdout,
  );
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.sessions[0].sessionId, "s2");

  const invalidLimit = runNode(CLI_BIN, ["doctor", "--dsh-usage", "--sessions", "0"], { env });
  assert.notEqual(invalidLimit.status, 0);
  assert.match(invalidLimit.stderr, /Invalid --sessions/);

  const missingHome = makeTempDir("agent-fast-dsh-usage-missing-");
  t.after(() => fs.rmSync(missingHome, { recursive: true, force: true }));
  const missingRes = runNode(CLI_BIN, ["doctor", "--dsh-usage", "--json"], {
    env: {
      ...process.env,
      HOME: missingHome,
      USERPROFILE: missingHome,
      DSH_HOME: path.join(missingHome, "does-not-exist"),
    },
  });
  assert.equal(missingRes.status, 0, missingRes.stderr);
  const missingReport = JSON.parse(missingRes.stdout);
  assert.equal(missingReport.exists, false);
  assert.deepEqual(missingReport.sessions, []);
  assert.match(missingReport.warnings.join(" "), /not found/);
  const missingText = runNode(CLI_BIN, ["doctor", "--dsh-usage"], {
    env: {
      ...process.env,
      HOME: missingHome,
      USERPROFILE: missingHome,
      DSH_HOME: path.join(missingHome, "does-not-exist"),
    },
  });
  assert.equal(missingText.status, 0, missingText.stderr);
  assert.match(missingText.stdout, /DSH usage/);
  assert.match(missingText.stdout, /not found/);
});

test("Windows Orca APPDATA detection and pi PATH warning work cross-platform", () => {
  const fakeHome = makeTempDir("agent-fast-wincompat-");
  const appData = path.join(fakeHome, "AppData", "Roaming");
  fs.mkdirSync(path.join(appData, "orca"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });

  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: appData,
    PATH: `/usr/bin:/bin:${path.dirname(process.execPath)}`,
  };

  const inst = runNode(CLI_BIN, ["install", "--targets", "pi", "--json"], { env });
  assert.equal(inst.status, 0, inst.stderr);
  const instJson = JSON.parse(inst.stdout);
  assert.ok(
    instJson.outcomes[0].warnings.some((w) => w.includes("PATH")),
    "pi install should warn when shim dir is missing from PATH",
  );

  const doc = runNode(CLI_BIN, ["doctor", "--json"], { env });
  assert.equal(doc.status, 0, doc.stderr);
  const docJson = JSON.parse(doc.stdout);
  const orca = docJson.hosts.find((h) => h.host === "orca");
  assert.equal(orca.detected, true, "Orca should be detected via APPDATA\\orca");
  const pi = docJson.hosts.find((h) => h.host === "pi");
  assert.ok(pi.warnings.some((w) => w.includes("PATH")));

  fs.rmSync(fakeHome, { recursive: true, force: true });
});

function buildAsarArchive(dir, archiveName, entries) {
  const headerFiles = {};
  let offset = 0;
  const packedParts = [];
  const unpackedFiles = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const parts = entry.path.split("/");
    let node = headerFiles;
    for (let i = 0; i < parts.length - 1; i++) {
      const dirName = parts[i];
      if (!node[dirName]) node[dirName] = { files: {} };
      node = node[dirName].files;
    }
    const fileName = parts[parts.length - 1];
    if (entry.unpacked) {
      node[fileName] = { size: content.length, unpacked: true };
      unpackedFiles.push({ path: entry.path, content });
    } else {
      // Mix numeric and string offsets to cover both historical header encodings.
      node[fileName] = {
        size: content.length,
        offset: offset % 2 === 0 ? String(offset) : offset,
      };
      packedParts.push(content);
      offset += content.length;
    }
  }
  const headerBytes = Buffer.from(JSON.stringify({ files: headerFiles }), "utf8");
  const paddedLen = Math.ceil(headerBytes.length / 4) * 4;
  const headerPickle = Buffer.alloc(8 + paddedLen);
  headerPickle.writeUInt32LE(4 + paddedLen, 0);
  headerPickle.writeUInt32LE(headerBytes.length, 4);
  headerBytes.copy(headerPickle, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerPickle.length, 4);
  const archivePath = path.join(dir, archiveName);
  fs.writeFileSync(archivePath, Buffer.concat([sizeBuf, headerPickle, ...packedParts]));
  for (const unpacked of unpackedFiles) {
    const unpackedPath = path.join(
      dir,
      `${archiveName}.unpacked`,
      ...unpacked.path.split("/"),
    );
    fs.mkdirSync(path.dirname(unpackedPath), { recursive: true });
    fs.writeFileSync(unpackedPath, unpacked.content);
  }
  return archivePath;
}

test("asar virtual paths: glob, text/regex search, slices, outline, unpacked, guards", () => {
  const tmp = makeTempDir("agent-fast-asar-");
  try {
    const cartJs = [
      "import path from 'node:path';",
      "",
      "export function computeTotal(items) {",
      "  let total = 0;",
      "  for (const item of items) {",
      "    total += item.price * item.qty;",
      "  }",
      "  return total;",
      "}",
      "",
      "export class CartWidget {",
      "  constructor(name) {",
      "    this.name = name;",
      "  }",
      "  render() {",
      "    return `cart:${this.name}`;",
      "  }",
      "}",
      "",
      "export const CART_MARKER = 'ASAR_CART_MARKER_XYZ';",
    ].join("\n");
    buildAsarArchive(tmp, "app.asar", [
      { path: "out/shared/cart.js", content: cartJs },
      {
        path: "out/shared/data.json",
        content: JSON.stringify({ marker: "JSON_ASAR_MARKER", nested: { a: 1 } }, null, 2),
      },
      {
        path: "out/assets/binary.dat",
        content: Buffer.from("BINARY_MARKER_IN_ASAR\u0000\u0000", "utf8"),
      },
      {
        path: "out/shared/large.js",
        content: `LARGE_ASAR_MARKER\n${"x".repeat(2 * 1024 * 1024 + 128)}`,
      },
      {
        path: "native/unpacked.txt",
        content: "UNPACKED_ASAR_MARKER\nsecond unpacked line\n",
        unpacked: true,
      },
    ]);
    fs.writeFileSync(path.join(tmp, "secret.txt"), "TOP_SECRET_SHOULD_NOT_LEAK\n");
    fs.writeFileSync(path.join(tmp, "bad.asar"), "not an asar archive");
    fs.mkdirSync(path.join(tmp, "folder.asar"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "folder.asar", "inside.js"),
      "export function INSIDE_REAL_ASAR_DIR() {\n  return 1;\n}\n",
    );

    const invoke = (tool, payload) => {
      const res = runNode(CLI_BIN, [
        tool,
        "--json",
        JSON.stringify({ cwd: tmp, ...payload }),
      ]);
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        out: `${res.stdout}\n${res.stderr}`,
      };
    };
    const runToolOk = (tool, payload) => {
      const res = invoke(tool, payload);
      assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
      return res.stdout;
    };

    // glob: whole-archive scope and a directory entry prefix
    const globAll = runToolOk("search", {
      queries: [{ type: "glob", pattern: "out/**/*.js", path: "app.asar" }],
    });
    assert.match(globAll, /app\.asar\/out\/shared\/cart\.js/);
    assert.match(globAll, /app\.asar\/out\/shared\/large\.js/);
    assert.doesNotMatch(globAll, /out\/assets\/binary\.dat/);
    const globDir = runToolOk("search", {
      queries: [{ type: "glob", pattern: "*.js", path: "app.asar/out/shared" }],
    });
    assert.match(globDir, /app\.asar\/out\/shared\/cart\.js/);
    assert.doesNotMatch(globDir, /out\/assets/);
    assert.doesNotMatch(globDir, /native\/unpacked/);

    // text search inside an entire archive; labels are usable virtual paths
    const textSearch = runToolOk("search", {
      queries: [{ type: "text", pattern: "ASAR_CART_MARKER_XYZ", path: "app.asar" }],
    });
    assert.match(textSearch, /app\.asar\/out\/shared\/cart\.js/);
    assert.match(textSearch, /20: export const CART_MARKER = 'ASAR_CART_MARKER_XYZ';/);
    const labelMatch = /^(app\.asar\/out\/shared\/cart\.js)$/m.exec(textSearch);
    assert.ok(labelMatch, `expected virtual path label in:\n${textSearch}`);
    const cartLabel = labelMatch[1];

    // follow-up read_slices line range using the label returned by batch_search
    const sliceRange = runToolOk("slice", {
      lineRanges: [`${cartLabel}:11-15`],
    });
    assert.match(sliceRange, /## Slice: app\.asar\/out\/shared\/cart\.js \(20 lines\)/);
    assert.match(sliceRange, /12:   constructor\(name\)/);
    assert.match(sliceRange, /13:     this\.name = name;/);
    assert.match(sliceRange, /15:   render\(\)/);

    // regex search scoped to a single entry inside the archive
    const regexSearch = runToolOk("search", {
      queries: [
        {
          type: "regex",
          pattern: "export (?:function|class) \\w+",
          path: "app.asar/out/shared/cart.js",
        },
      ],
    });
    assert.match(regexSearch, /3: export function computeTotal/);
    assert.match(regexSearch, /11: export class CartWidget/);

    // symbol query maps through the same asar content search
    const symbolSearch = runToolOk("search", {
      queries: [{ type: "symbol", pattern: "computeTotal", path: "app.asar" }],
    });
    assert.match(symbolSearch, /app\.asar\/out\/shared\/cart\.js/);
    assert.match(symbolSearch, /computeTotal/);

    // read_slices symbol body on the virtual entry
    const symbolSlice = runToolOk("slice", {
      symbols: [`${cartLabel}::computeTotal`],
    });
    assert.match(symbolSlice, /## Symbols: app\.asar\/out\/shared\/cart\.js \(20 lines\)/);
    assert.match(symbolSlice, /computeTotal/);
    assert.match(symbolSlice, /total \+= item\.price \* item\.qty;/);
    assert.match(symbolSlice, /return total;/);

    // quick_outline outline + skeleton on the JS entry
    const outline = runToolOk("outline", { paths: [cartLabel] });
    assert.match(outline, /## Outline: app\.asar\/out\/shared\/cart\.js \(20 lines\)/);
    assert.match(outline, /computeTotal/);
    assert.match(outline, /CartWidget/);
    assert.match(outline, /render/);
    const skeleton = runToolOk("outline", { paths: [cartLabel], mode: "skeleton" });
    assert.match(skeleton, /## Skeleton: app\.asar\/out\/shared\/cart\.js \(20 lines\)/);
    assert.match(skeleton, /computeTotal/);

    // unpacked entries are read via the sibling `.asar.unpacked` directory
    const unpackedSearch = runToolOk("search", {
      queries: [
        { type: "text", pattern: "UNPACKED_ASAR_MARKER", path: "app.asar/native" },
      ],
    });
    assert.match(unpackedSearch, /app\.asar\/native\/unpacked\.txt/);
    assert.match(unpackedSearch, /1: UNPACKED_ASAR_MARKER/);
    const unpackedSlice = runToolOk("slice", {
      lineRanges: ["app.asar/native/unpacked.txt:1-2"],
    });
    assert.match(unpackedSlice, /UNPACKED_ASAR_MARKER/);
    assert.match(unpackedSlice, /second unpacked line/);

    // binary and oversized entries are skipped by search
    const binarySearch = runToolOk("search", {
      queries: [
        { type: "text", pattern: "BINARY_MARKER_IN_ASAR", path: "app.asar" },
      ],
    });
    assert.match(binarySearch, /\(no matches\)/);
    const largeSearch = runToolOk("search", {
      queries: [
        { type: "text", pattern: "LARGE_ASAR_MARKER", path: "app.asar" },
      ],
    });
    assert.match(largeSearch, /\(no matches\)/);

    // a real directory whose name ends in `.asar` keeps normal filesystem behavior
    const realDirOutline = runToolOk("outline", { paths: ["folder.asar/inside.js"] });
    assert.match(realDirOutline, /INSIDE_REAL_ASAR_DIR/);
    const realDirSearch = runToolOk("search", {
      queries: [{ type: "text", pattern: "INSIDE_REAL_ASAR_DIR", path: "folder.asar" }],
    });
    assert.match(realDirSearch, /folder\.asar\/inside\.js/);
    assert.match(realDirSearch, /INSIDE_REAL_ASAR_DIR/);

    // clear errors: missing/invalid archive, missing entry, directory entry
    const missingArchive = invoke("search", {
      queries: [{ type: "text", pattern: "x", path: "missing.asar" }],
    });
    assert.match(missingArchive.out, /asar archive not found/);
    const invalidArchive = invoke("search", {
      queries: [{ type: "text", pattern: "x", path: "bad.asar" }],
    });
    assert.match(invalidArchive.out, /Invalid asar archive/);
    const missingEntry = invoke("search", {
      queries: [{ type: "text", pattern: "x", path: "app.asar/out/nope.js" }],
    });
    assert.match(missingEntry.out, /asar entry not found: 'out\/nope\.js'/);
    const missingEntrySlice = invoke("slice", {
      lineRanges: ["app.asar/out/nope.js:1-2"],
    });
    assert.match(missingEntrySlice.out, /ERROR: asar entry not found/);
    const dirOutline = invoke("outline", { paths: ["app.asar/out/shared"] });
    assert.match(dirOutline.out, /ERROR: asar path is a directory, not a file/);
    const rootOutline = invoke("outline", { paths: ["app.asar"] });
    assert.match(rootOutline.out, /ERROR: asar path is an archive root, not a file entry/);

    // `..` traversal is rejected before path resolution can collapse it
    const traversalSearch = invoke("search", {
      queries: [{ type: "text", pattern: "TOP_SECRET", path: "app.asar/../secret.txt" }],
    });
    assert.match(traversalSearch.out, /path traversal outside the archive is not allowed/);
    assert.doesNotMatch(traversalSearch.out, /TOP_SECRET_SHOULD_NOT_LEAK/);
    const traversalSlice = invoke("slice", {
      lineRanges: ["app.asar/out/../../secret.txt:1-2"],
    });
    assert.match(traversalSlice.out, /path traversal outside the archive is not allowed/);
    assert.doesNotMatch(traversalSlice.out, /TOP_SECRET_SHOULD_NOT_LEAK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex install writes trusted hooks.state entries across multiple SessionStart groups and preserves foreign state", (t) => {
  const home = makeTempDir("agent-fast-codex-trust-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const hooksPath = path.join(codexDir, "hooks.json");
  const configPath = path.join(codexDir, "config.toml");
  const fakeBin = writeFakeCodexExecutable(path.join(home, "fake-codex"));
  const env = codexTestEnv(home, { AGENT_FAST_CODEX_BIN: fakeBin });

  const orcaGroup = {
    hooks: [{ type: "command", command: "C:/Users/alice/.orca/agent-hooks/codex-hook.cmd", timeout: 10 }],
  };
  const userGroup = {
    hooks: [{ type: "command", command: "echo user-keep", timeout: 7 }],
  };
  fs.writeFileSync(
    hooksPath,
    JSON.stringify(
      {
        hooks: {
          SessionStart: [orcaGroup, userGroup],
          Stop: [{ hooks: [{ type: "command", command: "echo stop-keep" }] }],
        },
      },
      null,
      2,
    ),
  );
  const foreignHash1 = `sha256:${"1".repeat(64)}`;
  const foreignHash2 = `sha256:${"2".repeat(64)}`;
  const foreignStopHash = `sha256:${"3".repeat(64)}`;
  const staleHash = `sha256:${"0".repeat(64)}`;
  const stateSection = (key, hash, enabled = true) =>
    `[hooks.state.'${key}']\nenabled = ${enabled}\ntrusted_hash = "${hash}"`;
  const initialConfig = [
    "# user comment",
    'model = "gpt-5"',
    "",
    stateSection(codexHookStateKey(hooksPath, "session_start", 0), foreignHash1),
    "",
    stateSection(codexHookStateKey(hooksPath, "session_start", 1), foreignHash2),
    "",
    stateSection(codexHookStateKey(hooksPath, "stop", 0), foreignStopHash),
    "",
    stateSection(codexHookStateKey(hooksPath, "session_start", 2), staleHash),
    "",
  ].join("\n");
  fs.writeFileSync(configPath, initialConfig);
  fs.writeFileSync(path.join(codexDir, "AGENTS.md"), "# Existing Codex Rules\n");

  const install = () => {
    const res = runNode(CLI_BIN, ["install", "--targets", "codex", "--json"], { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).outcomes[0];
  };

  const first = install();
  assert.equal(first.status, "installed");
  assert.deepEqual(first.warnings, []);
  const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.equal(hooks.hooks.SessionStart.length, 3);
  assert.equal(hooks.hooks.SessionStart[0].hooks[0].command, orcaGroup.hooks[0].command);
  assert.equal(hooks.hooks.SessionStart[1].hooks[0].command, "echo user-keep");
  assert.match(hooks.hooks.SessionStart[2].hooks[0].command, /--tag agent-fast-codex-session-start/);

  const configAfter = fs.readFileSync(configPath, "utf8");
  assert.match(configAfter, /# user comment/);
  assert.match(configAfter, /model = "gpt-5"/);
  assert.doesNotMatch(configAfter, new RegExp(staleHash));
  const state = readHooksStateEntries(configAfter);
  const byKey = new Map(state.map((entry) => [entry.key, entry]));
  assert.equal(byKey.get(codexHookStateKey(hooksPath, "session_start", 0)).hash, foreignHash1);
  assert.equal(byKey.get(codexHookStateKey(hooksPath, "session_start", 1)).hash, foreignHash2);
  assert.equal(byKey.get(codexHookStateKey(hooksPath, "stop", 0)).hash, foreignStopHash);
  const expectedHash = fakeCodexHookHash(
    "session_start",
    null,
    hooks.hooks.SessionStart[2].hooks[0],
  );
  const managedKeys = codexHookStateKeyVariants(hooksPath, "session_start", 2);
  for (const key of managedKeys) {
    const entry = byKey.get(key);
    assert.ok(entry, `missing managed trust entry for ${key}`);
    assert.equal(entry.enabled, true);
    assert.equal(entry.hash, expectedHash);
  }
  assert.equal(
    state.filter((entry) => entry.key.includes(":session_start:2:0")).length,
    managedKeys.length,
    "managed trust entries must not be duplicated",
  );

  // Idempotent reinstall leaves files byte-identical and reports no changes.
  const configSnapshot = fs.readFileSync(configPath, "utf8");
  const hooksSnapshot = fs.readFileSync(hooksPath, "utf8");
  const second = install();
  assert.deepEqual(second.changes, []);
  assert.deepEqual(second.warnings, []);
  assert.equal(fs.readFileSync(configPath, "utf8"), configSnapshot);
  assert.equal(fs.readFileSync(hooksPath, "utf8"), hooksSnapshot);

  const doctor = runNode(CLI_BIN, ["doctor", "--json"], { env });
  assert.equal(doctor.status, 0, doctor.stderr);
  const codexDoc = JSON.parse(doctor.stdout).hosts.find((h) => h.host === "codex");
  assert.equal(codexDoc.configured, true);
  assert.equal(codexDoc.healthy, true);
  assert.match(codexDoc.details.join("\n"), /SessionStart hook trust: trusted/);
  assert.deepEqual(codexDoc.warnings, []);

  // Uninstall removes the managed hook, MCP block and trust entries while
  // preserving foreign hooks and foreign hooks.state entries.
  const unRes = runNode(CLI_BIN, ["uninstall", "--targets", "codex", "--json"], { env });
  assert.equal(unRes.status, 0, unRes.stderr);
  const unOut = JSON.parse(unRes.stdout).outcomes[0];
  assert.equal(unOut.status, "uninstalled");
  const hooksAfter = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.deepEqual(hooksAfter.hooks.SessionStart, [orcaGroup, userGroup]);
  assert.equal(hooksAfter.hooks.Stop.length, 1);
  const configFinal = fs.readFileSync(configPath, "utf8");
  assert.match(configFinal, /# user comment/);
  assert.match(configFinal, /model = "gpt-5"/);
  assert.doesNotMatch(configFinal, /\[mcp_servers\.agent-fast\]/);
  assert.doesNotMatch(configFinal, /session_start:2:0/);
  const finalState = new Map(
    readHooksStateEntries(configFinal).map((entry) => [entry.key, entry]),
  );
  assert.equal(finalState.get(codexHookStateKey(hooksPath, "session_start", 0)).hash, foreignHash1);
  assert.equal(finalState.get(codexHookStateKey(hooksPath, "session_start", 1)).hash, foreignHash2);
  assert.equal(finalState.get(codexHookStateKey(hooksPath, "stop", 0)).hash, foreignStopHash);
});

test("Codex stale hook index/hash trust is refreshed and doctor flags modified, disabled and untrusted hooks", (t) => {
  const home = makeTempDir("agent-fast-codex-stale-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const hooksPath = path.join(codexDir, "hooks.json");
  const configPath = path.join(codexDir, "config.toml");
  const fakeBin = writeFakeCodexExecutable(path.join(home, "fake-codex"));
  const env = codexTestEnv(home, { AGENT_FAST_CODEX_BIN: fakeBin });
  const foreignOrcaHash = `sha256:${"a".repeat(64)}`;

  const orcaGroup = {
    hooks: [{ type: "command", command: "C:/Users/alice/.orca/agent-hooks/codex-hook.cmd", timeout: 10 }],
  };
  fs.writeFileSync(
    hooksPath,
    JSON.stringify({ hooks: { SessionStart: [orcaGroup] } }, null, 2),
  );
  fs.writeFileSync(
    configPath,
    [
      'model = "gpt-5"',
      "",
      `[hooks.state.'${codexHookStateKey(hooksPath, "session_start", 0)}']`,
      "enabled = true",
      `trusted_hash = "${foreignOrcaHash}"`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(codexDir, "AGENTS.md"), "# Existing Codex Rules\n");

  const runCli = (args) => {
    const res = runNode(CLI_BIN, args, { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const install = () => runCli(["install", "--targets", "codex", "--json"]).outcomes[0];
  const doctor = () =>
    runCli(["doctor", "--json"]).hosts.find((h) => h.host === "codex");

  assert.equal(install().status, "installed");
  const hooks1 = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.equal(hooks1.hooks.SessionStart.length, 2);
  let doc = doctor();
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, true);
  assert.match(doc.details.join("\n"), /SessionStart hook trust: trusted/);

  // Inserting a foreign group before ours shifts the agent-fast group from
  // index 1 to index 2; the stale index-1 state entry must go away.
  hooks1.hooks.SessionStart.splice(1, 0, {
    hooks: [{ type: "command", command: "echo later-keep", timeout: 4 }],
  });
  fs.writeFileSync(hooksPath, JSON.stringify(hooks1, null, 2));
  doc = doctor();
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, false);
  assert.match(doc.warnings.join(" "), /untrusted/);
  assert.match(doc.warnings.join(" "), /Hooks UI/);
  assert.match(doc.warnings.join(" "), /--dangerously-bypass-hook-trust/);

  const reinstalled = install();
  assert.equal(reinstalled.status, "installed");
  const hooks2 = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.equal(hooks2.hooks.SessionStart.length, 3);
  assert.equal(hooks2.hooks.SessionStart[1].hooks[0].command, "echo later-keep");
  assert.match(hooks2.hooks.SessionStart[2].hooks[0].command, /--tag agent-fast-codex-session-start/);
  let configText = fs.readFileSync(configPath, "utf8");
  let state = readHooksStateEntries(configText);
  assert.equal(
    state.some((entry) => entry.key === codexHookStateKey(hooksPath, "session_start", 1)),
    false,
    "stale managed state entry at the old index should be removed",
  );
  const expectedHash = fakeCodexHookHash(
    "session_start",
    null,
    hooks2.hooks.SessionStart[2].hooks[0],
  );
  const managedKeys = codexHookStateKeyVariants(hooksPath, "session_start", 2);
  for (const key of managedKeys) {
    const entry = state.find((e) => e.key === key);
    assert.ok(entry, `missing refreshed trust entry for ${key}`);
    assert.equal(entry.enabled, true);
    assert.equal(entry.hash, expectedHash);
  }
  assert.equal(
    state.find(
      (entry) => entry.key === codexHookStateKey(hooksPath, "session_start", 0),
    ).hash,
    foreignOrcaHash,
    "foreign Orca hook state must be preserved",
  );
  doc = doctor();
  assert.equal(doc.healthy, true);
  assert.match(doc.details.join("\n"), /SessionStart hook trust: trusted/);

  // Stale/hash-mismatched trust entry -> doctor reports modified and unhealthy.
  const nativeKey2 = managedKeys[0];
  const staleHash = `sha256:${"f".repeat(64)}`;
  fs.writeFileSync(
    configPath,
    patchHooksStateEntry(configText, nativeKey2, { hash: staleHash }),
  );
  doc = doctor();
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, false);
  assert.match(doc.details.join("\n"), /modified\/stale hash/);
  assert.match(doc.warnings.join(" "), /--dangerously-bypass-hook-trust/);
  assert.equal(install().status, "installed");
  configText = fs.readFileSync(configPath, "utf8");
  assert.equal(
    readHooksStateEntries(configText).find((entry) => entry.key === nativeKey2).hash,
    expectedHash,
  );
  assert.equal(doctor().healthy, true);

  // Disabled trust entry -> doctor reports disabled and unhealthy.
  fs.writeFileSync(
    configPath,
    patchHooksStateEntry(configText, nativeKey2, { enabled: false }),
  );
  doc = doctor();
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, false);
  assert.match(doc.details.join("\n"), /disabled/);
  assert.equal(install().status, "installed");
  assert.equal(doctor().healthy, false);
  configText = fs.readFileSync(configPath, "utf8");
  for (const key of managedKeys) {
    assert.equal(readHooksStateEntries(configText).find(entry => entry.key === key).enabled, false);
    configText = patchHooksStateEntry(configText, key, { enabled: true });
  }
  fs.writeFileSync(configPath, configText);
  assert.equal(doctor().healthy, true);

  // Missing trust entries (while MCP + hook remain configured) -> untrusted warning.
  const strippedConfig = stripHooksStateSections(configText);
  assert.doesNotMatch(strippedConfig, /\[hooks\.state\./);
  fs.writeFileSync(configPath, strippedConfig);
  doc = doctor();
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, false);
  assert.match(doc.details.join("\n"), /SessionStart hook trust: untrusted/);
  assert.match(doc.warnings.join(" "), /untrusted/);
  assert.match(doc.warnings.join(" "), /Hooks UI/);
  assert.match(doc.warnings.join(" "), /--dangerously-bypass-hook-trust/);
  assert.equal(install().status, "installed");
  assert.equal(doctor().healthy, true);
});

test("Codex install without a hash source fails open with no bogus hash and doctor warns", (t) => {
  const home = makeTempDir("agent-fast-codex-nobin-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const hooksPath = path.join(codexDir, "hooks.json");
  const configPath = path.join(codexDir, "config.toml");
  const envNoBinary = codexTestEnv(home);
  const foreignOrcaHash = `sha256:${"b".repeat(64)}`;
  const staleHash = `sha256:${"0".repeat(64)}`;
  const orcaGroup = {
    hooks: [{ type: "command", command: "C:/Users/alice/.orca/agent-hooks/codex-hook.cmd", timeout: 10 }],
  };
  fs.writeFileSync(
    hooksPath,
    JSON.stringify({ hooks: { SessionStart: [orcaGroup] } }, null, 2),
  );
  fs.writeFileSync(
    configPath,
    [
      'model = "gpt-5"',
      "",
      `[hooks.state.'${codexHookStateKey(hooksPath, "session_start", 0)}']`,
      "enabled = true",
      `trusted_hash = "${foreignOrcaHash}"`,
      "",
      `[hooks.state.'${codexHookStateKey(hooksPath, "session_start", 1)}']`,
      "enabled = true",
      `trusted_hash = "${staleHash}"`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(codexDir, "AGENTS.md"), "# Existing Codex Rules\n");

  const install = (env) => {
    const res = runNode(CLI_BIN, ["install", "--targets", "codex", "--json"], { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).outcomes[0];
  };
  const doctor = (env) => {
    const res = runNode(CLI_BIN, ["doctor", "--json"], { env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).hosts.find((h) => h.host === "codex");
  };

  const first = install(envNoBinary);
  assert.equal(first.status, "installed");
  assert.match(first.warnings.join(" "), /Codex CLI binary not found/);
  assert.ok(
    first.warnings.some((w) => /could not be determined/i.test(w)),
    `expected trust warning, got ${JSON.stringify(first.warnings)}`,
  );
  let configText = fs.readFileSync(configPath, "utf8");
  assert.doesNotMatch(configText, new RegExp(staleHash));
  let state = readHooksStateEntries(configText);
  assert.equal(
    state.some((entry) => entry.key.includes(":session_start:1:0")),
    false,
    "no trust entry should be written without a hash source",
  );
  assert.equal(
    state.find((entry) => entry.key === codexHookStateKey(hooksPath, "session_start", 0)).hash,
    foreignOrcaHash,
    "foreign state must be preserved",
  );
  assert.equal(JSON.parse(fs.readFileSync(hooksPath, "utf8")).hooks.SessionStart.length, 2);

  let doc = doctor(envNoBinary);
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, false);
  assert.match(doc.details.join("\n"), /SessionStart hook trust: untrusted/);
  assert.match(doc.warnings.join(" "), /untrusted/);
  assert.match(doc.warnings.join(" "), /Hooks UI/);
  assert.match(doc.warnings.join(" "), /--dangerously-bypass-hook-trust/);

  // Still fail-open on repeated installs.
  const again = install(envNoBinary);
  assert.equal(again.status, "installed");
  assert.ok(again.warnings.some((w) => /could not be determined/i.test(w)));
  assert.doesNotMatch(fs.readFileSync(configPath, "utf8"), /session_start:1:0/);

  // With a binary available the hook becomes trusted; a later install where the
  // binary is temporarily unavailable keeps the existing entry and doctor
  // degrades gracefully to an "unverified" warning instead of untrusting it.
  const fakeBin = writeFakeCodexExecutable(path.join(home, "fake-codex"));
  const envWithBinary = codexTestEnv(home, { AGENT_FAST_CODEX_BIN: fakeBin });
  const trustedInstall = install(envWithBinary);
  assert.equal(trustedInstall.status, "installed");
  assert.deepEqual(trustedInstall.warnings, []);
  configText = fs.readFileSync(configPath, "utf8");
  const expectedHash = fakeCodexHookHash(
    "session_start",
    null,
    JSON.parse(fs.readFileSync(hooksPath, "utf8")).hooks.SessionStart[1].hooks[0],
  );
  assert.equal(
    readHooksStateEntries(configText).find(
      (entry) => entry.key === codexHookStateKey(hooksPath, "session_start", 1),
    ).hash,
    expectedHash,
  );
  assert.equal(doctor(envWithBinary).healthy, true);

  const preservedInstall = install(envNoBinary);
  assert.equal(preservedInstall.status, "installed");
  assert.ok(
    preservedInstall.warnings.some((w) => /could not be re-verified/i.test(w)),
    `expected re-verification warning, got ${JSON.stringify(preservedInstall.warnings)}`,
  );
  assert.equal(fs.readFileSync(configPath, "utf8"), configText);
  doc = doctor(envNoBinary);
  assert.equal(doc.configured, true);
  assert.equal(doc.healthy, true);
  assert.match(doc.details.join("\n"), /present in \[hooks\.state\] but hash could not be verified/);
  assert.match(doc.warnings.join(" "), /could not be verified/);
});

test("Codex binary discovery uses Orca codex-hook-trust.json and config.toml CODEX_CLI_PATH", (t) => {
  const homeOrca = makeTempDir("agent-fast-codex-orca-");
  t.after(() => fs.rmSync(homeOrca, { recursive: true, force: true }));
  const orcaCodexDir = path.join(homeOrca, ".codex");
  fs.mkdirSync(orcaCodexDir, { recursive: true });
  const fakeOrcaBin = writeFakeCodexExecutable(path.join(homeOrca, "fake-codex"));
  const orcaDataDir = path.join(homeOrca, "orca-data");
  fs.mkdirSync(orcaDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(orcaDataDir, "codex-hook-trust.json"),
    JSON.stringify({
      binaries: {
        [fakeOrcaBin.replace(/\\/g, "/")]: { fingerprint: "test", codexVersion: "fake" },
      },
      versions: {},
    }),
  );
  fs.writeFileSync(
    path.join(orcaCodexDir, "hooks.json"),
    JSON.stringify(
      { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep", timeout: 10 }] }] } },
      null,
      2,
    ),
  );
  const envOrca = codexTestEnv(homeOrca, { ORCA_USER_DATA_PATH: orcaDataDir });
  const orcaRes = runNode(CLI_BIN, ["install", "--targets", "codex", "--json"], {
    env: envOrca,
  });
  assert.equal(orcaRes.status, 0, orcaRes.stderr);
  assert.deepEqual(JSON.parse(orcaRes.stdout).outcomes[0].warnings, []);
  const orcaConfig = fs.readFileSync(path.join(orcaCodexDir, "config.toml"), "utf8");
  assert.match(orcaConfig, /\[hooks\.state\.'[^']*session_start:1:0'\]/);
  const orcaDoctor = runNode(CLI_BIN, ["doctor", "--json"], { env: envOrca });
  assert.equal(orcaDoctor.status, 0, orcaDoctor.stderr);
  const orcaDoc = JSON.parse(orcaDoctor.stdout).hosts.find((h) => h.host === "codex");
  assert.equal(orcaDoc.healthy, true);
  assert.match(orcaDoc.details.join("\n"), /Orca codex-hook-trust\.json/);

  const homeConfig = makeTempDir("agent-fast-codex-configbin-");
  t.after(() => fs.rmSync(homeConfig, { recursive: true, force: true }));
  const configCodexDir = path.join(homeConfig, ".codex");
  fs.mkdirSync(configCodexDir, { recursive: true });
  const fakeConfigBin = writeFakeCodexExecutable(path.join(homeConfig, "fake-codex"));
  fs.writeFileSync(
    path.join(configCodexDir, "hooks.json"),
    JSON.stringify(
      { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep", timeout: 10 }] }] } },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(configCodexDir, "config.toml"),
    [
      'model = "gpt-5"',
      "",
      "[mcp_servers.node_repl.env]",
      `CODEX_CLI_PATH = '${fakeConfigBin}'`,
      "",
    ].join("\n"),
  );
  const envConfig = codexTestEnv(homeConfig);
  const configRes = runNode(CLI_BIN, ["install", "--targets", "codex", "--json"], {
    env: envConfig,
  });
  assert.equal(configRes.status, 0, configRes.stderr);
  assert.deepEqual(JSON.parse(configRes.stdout).outcomes[0].warnings, []);
  assert.match(
    fs.readFileSync(path.join(configCodexDir, "config.toml"), "utf8"),
    /\[hooks\.state\.'[^']*session_start:1:0'\]/,
  );
  const configDoctor = runNode(CLI_BIN, ["doctor", "--json"], { env: envConfig });
  assert.equal(configDoctor.status, 0, configDoctor.stderr);
  const configDoc = JSON.parse(configDoctor.stdout).hosts.find((h) => h.host === "codex");
  assert.equal(configDoc.healthy, true);
  assert.match(configDoc.details.join("\n"), /codex config\.toml CODEX_CLI_PATH/);
});
