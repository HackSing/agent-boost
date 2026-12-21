// Inspect names and installation metadata only. Never execute a downstream script.
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dist } from "./fixture.mjs";
const home = os.homedir();
const read = (p) => fs.readFileSync(p, "utf8");
const trust =
  createRequire(dist + "agent-fast.mjs")("smol-toml").parse(
    read(home + "/.codex/config.toml"),
  ).projects ?? {};
const list = JSON.parse(
  read(home + "/.agent-fast-downstreams/projects.json"),
).projects;
for (const name of process.argv.slice(2)) {
  if (!/^[\w-]+$/.test(name)) throw Error("name");
  if (!list.some((p) => p.name === name))
    list.push({ name, path: home + "/projects/" + name });
}
for (const project of list) {
  const cwd = fs.realpathSync(project.path);
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      },
    );
  if (git("rev-parse", "--show-toplevel").trim() !== cwd) throw Error("root");
  const files = git("ls-files", "-z").split("\0").filter(Boolean);
  const groups = {};
  for (const file of files) {
    const ext = file.match(/\.([cm]?[jt]sx?|py|go|rs|java|cpp|c|h)$/)?.[1];
    if (ext) (groups[ext] ??= []).push(file.split("/").length - 1);
  }
  const ext = Object.keys(groups).sort(
    (a, b) => groups[b].length - groups[a].length,
  )[0];
  const depths = groups[ext]?.sort((a, b) => a - b) ?? [0];
  const shape =
    "dir/".repeat(Math.min(12, depths[Math.floor(depths.length / 2)])) +
    "unique." +
    (ext ?? "ts");
  const overrides = [
    ".agents/hooks.json",
    ".agents/mcp_config.json",
    ".gemini/config/hooks.json",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".dsh/cordis.yml",
    ".dsh/cordis.patch.yml",
    ".mcp.json",
    "AGENTS.override.md",
  ].filter((p) => fs.existsSync(cwd + "/" + p));
  const harness = JSON.parse(read(cwd + "/.docs-harness/config.json"));
  const script = "scripts/harness.py";
  const routed = read(cwd + "/AGENTS.md");
  const checks =
    files.includes(script) &&
    fs.statSync(cwd + "/" + script).isFile() &&
    routed.includes(script);
  const nested = files.filter((p) =>
    /\/(AGENTS(?:\.override)?\.md|\.codex\/(config.toml|hooks.json)|\.agents\/hooks.json)$/.test(
      p,
    ),
  ).length;
  const hooks = git("rev-parse", "--git-path", "hooks/pre-commit").trim();
  const exists = fs.existsSync(
    hooks.startsWith("/") ? hooks : cwd + "/" + hooks,
  );
  const wt = git("worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((v) => v.startsWith("worktree ")).length;
  console.log(
    project.name,
    harness.version,
    files.length,
    wt,
    shape,
    ext ? depths.length : 0,
    trust[cwd]?.trust_level ?? "-",
    overrides.join(",") || "-",
    nested,
    checks,
    exists,
    routed.includes("agent-fast:start"),
  );
  for (const host of ["agy", "codex", "dsh"]) {
    const result = execFileSync(
      process.execPath,
      [fileURLToPath(new URL(host + ".mjs", import.meta.url))],
      {
        env: {
          PATH: process.env.PATH,
          CONTEXT_SHAPE: shape,
          CONTEXT_GATE: process.env.CONTEXT_GATE,
        },
        encoding: "utf8",
        timeout: 45000,
      },
    );
    console.log(project.name, host, "PASS", result.length);
  }
}
