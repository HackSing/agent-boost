import { fixture, dist } from "./fixture.mjs";
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import readline from "node:readline";
const { clean, home, cwd, env } = fixture();
const host = "codex",
  path = home + "/.local/share/agent-fast",
  dir = path + "/stats-v1/codex-0",
  entry = dist + "mcp-server.mjs";
const id = (p) => {
  let s = fs.statSync(p);
  return s.dev + ":" + s.ino;
};
function put(f, v) {
  fs.mkdirSync(f.slice(0, f.lastIndexOf("/")), { recursive: true, mode: 448 });
  fs.writeFileSync(f, JSON.stringify(v), { mode: 384 });
}
const policy = {
  version: 1,
  codex: {
    entry: { logs: entry, context: dist + "hook-bridge.mjs" },
    logs: true,
    context: true,
  },
  roots: [
    {
      path: cwd,
      id: id(cwd),
      git: id(cwd + "/.git"),
      logs: true,
      context: true,
    },
  ],
};
const run = (cmd, ...extra) =>
  execFileSync(
    "/usr/bin/python3",
    [
      "-IBS",
      dist + "fast_stats.py",
      cmd,
      "--host",
      host,
      "--project",
      "sample",
      ...extra,
    ],
    { env, cwd, encoding: "utf8" },
  );
const rows = () =>
  fs
    .readFileSync(dir + "/events", "utf8")
    .split("\n")
    .filter(Boolean)
    .map((x) => JSON.parse(x));
const servers = [];
function client(extra = [], root = cwd) {
  const p = spawn(process.execPath, [...extra, entry, "--host", host], {
    env,
    cwd: root,
  });
  servers.push(p);
  const lines = readline
    .createInterface({ input: p.stdout })
    [Symbol.asyncIterator]();
  let id = 0;
  return {
    p,
    call: async (command = "true") => {
      p.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: {
            name: "run_checks",
            arguments: { cwd: root, commands: [{ command }] },
          },
        }) + "\n",
      );
      const line = await lines.next();
      return !line.done && !JSON.parse(line.value).result.isError;
    },
  };
}
try {
  put(path + "/daily/policy.json", policy);
  put(home + "/.agent-fast-downstreams/projects.json", {
    projects: [{ path: cwd }],
  });
  run("enable");
  const pool = Array.from({ length: 4 }, () => client());
  for (let i = 0; i < 6; i++)
    assert.ok((await Promise.all(pool.map((s) => s.call()))).every(Boolean));
  assert.equal(rows().length, 24);
  assert.equal(new Set(rows().map((r) => r.id)).size, 24);
  const p = client([], home);
  await p.call();
  assert.equal(rows().length, 24);
  // Inject an ENOSPC only at the telemetry append. Subsequent success reports a drop.
  const patch = home + "/fail.cjs";
  fs.writeFileSync(
    patch,
    `const fs=require("node:fs"),write=fs.writeSync;let armed=true;fs.writeSync=function(fd,data,...rest){if(armed&&typeof data==='string'&&data.startsWith('{"v":1,')){armed=false;throw Object.assign(Error(),{code:"ENOSPC"})}return write.call(this,fd,data,...rest)}`,
  );
  const failing = client(["--require", patch]);
  assert.ok(await failing.call());
  assert.equal(rows().length, 24);
  assert.ok(await failing.call());
  assert.equal(rows().at(-1).priorDrops, 1);
  const victim = client();
  const pending = victim.call("touch ready; sleep 0.3");
  for (let i = 0; i < 100 && !fs.existsSync(cwd + "/ready"); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(cwd + "/ready"));
  victim.p.kill("SIGKILL");
  await pending;
  assert.equal(rows().length, 25);
  const info = JSON.parse(run("today", "--json")).hosts.codex.fast;
  assert.equal(info.events, 25);
  assert.equal(info.health.priorDrops, 1);
  run("pause");
  await pool[0].call();
  assert.equal(rows().length, 25);
  run("enable");
  await pool[0].call();
  assert.equal(rows().length, 26);
  const events = dir + "/events";
  fs.truncateSync(events, 8388608);
  assert.ok(await pool[0].call());
  assert.equal(fs.statSync(events).size, 8388608);
  const full = JSON.parse(run("doctor", "--json")).hosts.codex.fast;
  assert.equal(full.health.full, 1);
  assert.equal(full.text_delta_bytes, null);
  for (const flags of [[], ["--html"]])
    assert.match(run("today", ...flags), /存在缺口.*full/);
  run("clear");
  assert.equal(rows().length, 0);
  run("revoke");
  assert.ok(!fs.existsSync(dir));
  console.log(
    "PASS concurrent, foreign root, disk full, drop, hard kill invisible, live pause, clear, revoke",
  );
} finally {
  servers.forEach((p) => p.kill());
  await new Promise((r) => setTimeout(r, 400));
  clean();
}
