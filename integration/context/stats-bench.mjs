import { acp } from "./stats-acp.mjs";
// Synthetic only. Pair order alternates; raw observations include failed and late requests.
import { fixture, dist } from "./fixture.mjs";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

// Only instrument temporary copies. No diagnostics switch in production bundles.
function instrument(name, home) {
  const target = home + "/" + name;
  const src = fs.readFileSync((process.env.BENCH_DIST || dist) + name, "utf8");
  const i = src.indexOf("function contextAttempt(");
  const j = src.indexOf("async function attempt(", i);
  if (i < 0 || j < 0 || !src.includes("drops.delete(scope)"))
    throw Error("bundle shape");
  const updated =
    src
      .slice(0, i)
      .replace(
        "if (left() < 60) return;",
        'if (left() < 60) {diag.reason="reserve";return;}',
      )
      .replace(
        "drops.delete(scope)",
        'diag.reason="written";drops.delete(scope)',
      )
      .replace(
        "if (drops.size < 64",
        'diag.reason=left()<30?"late":"error";if (drops.size < 64',
      ) +
    `import benchFS from "node:fs";let diag;
    function contextAttempt(host,cwd,fn) {
      diag={reason:"none"};
      const t=performance.now();
      const s=start(host,cwd,"context");
      const u=performance.now();
      diag.setup=u-t;
      try{return s?active.run(s.row,fn):fn()}
      finally {
        const v=performance.now();
        if(s){
          if (!s.row.generated && !s.row.error && !s.row.timeout && !s.row.duplicate && !s.row.filtered) s.row.unknown=1;
          s.end();
        }
        diag.finish=performance.now()-v;
        diag.body=v-u;
        diag.result=s?.row.generated?"hit":s?.row.timeout?"timeout":s?.row.error?"error":s?.row.unknown?"unknown":"other";
        if(host==="pi"||(host==="dsh"&&!process.env.DSH_HOME))globalThis.diag=diag;
        else if(host==="antigravity"||host==="dsh") benchFS.writeFileSync(process.env.HOME+"/diag",JSON.stringify({...diag,hook:performance.now()})); else process.stderr.write(JSON.stringify(diag)+"\\n")
      }
    }
    ` +
    src.slice(j);
  fs.writeFileSync(
    target,
    src.includes("setup > 1.5")
      ? updated.replace(
          'left()<30?"late":"error"',
          'left()<30?"late":diag.setup>1.5?"setup":"error"',
        )
      : updated,
  );
  return target;
}
if (process.argv[2] === "worker") {
  const host = process.argv[3],
    entry = process.argv[4],
    cwd = process.cwd();
  const module = await import(entry);
  let ask;
  if (host === "pi")
    module.default({
      on(_, fn) {
        ask = fn;
      },
      registerTool() {},
    });
  else
    module.apply(
      {
        on(k, fn) {
          if (k === "agent/pre-step") ask = fn;
        },
        tools: {
          register() {
            return () => {};
          },
        },
      },
      { snapshot: false, interceptPwsh: false },
    );
  const session = { id: "synthetic", header: { cwd } };
  for await (const k of readline.createInterface({ input: process.stdin })) {
    globalThis.diag = null;
    const prompt = "unique.ts:1";
    const hit =
      host === "pi"
        ? !!ask({ messageType: "user", prompt }, { cwd })
        : (
            await ask({ agent: { session } }, async () => ({
              messages: [
                {
                  role: "user",
                  source: { kind: "user" },
                  content: [{ type: "text", text: prompt }],
                },
              ],
            }))
          ).messages.length === 2;
    console.log(JSON.stringify([k !== "observe" && hit, globalThis.diag]));
  }
  process.exit();
}
const gate = process.argv[2];
const f = fixture(),
  { home, cwd, env } = f;
const base = home + "/.local/share/agent-fast/",
  hook = instrument("hook-bridge.mjs", home),
  entry = instrument("agent-fast-daily.mjs", home),
  dsh = instrument("dsh-plugin.mjs", home);
const key = (p) => {
  let s = fs.statSync(p);
  return s.dev + ":" + s.ino;
};
fs.mkdirSync(base + "daily", { recursive: true, mode: 448 });
const root = {
  path: cwd,
  id: key(cwd),
  git: key(cwd + "/.git"),
  context: true,
  logs: true,
};
fs.writeFileSync(
  base + "daily/policy.json",
  JSON.stringify({
    version: 1,
    roots: [root],
    antigravity: { context: true, entry: { context: hook } },
    dsh: { context: true, entry: { context: dsh } },
    pi: { context: true, entry: { context: entry } },
    codex: { context: true, entry: { context: hook } },
  }),
  { mode: 384 },
);
fs.mkdirSync(home + "/.agent-fast-downstreams");
fs.writeFileSync(
  home + "/.agent-fast-downstreams/projects.json",
  JSON.stringify({ projects: [{ path: cwd }] }),
  { mode: 384 },
);
function enable(host, on) {
  const d = base + "stats-v1/" + host + "-0/";
  if (!fs.existsSync(d)) {
    fs.mkdirSync(d, { recursive: true, mode: 448 });
    fs.writeFileSync(d + "events", "", { mode: 384 });
    fs.writeFileSync(d + "off", root.id + " " + root.git, { mode: 384 });
  }
  if (fs.existsSync(d + "on") !== on)
    fs.renameSync(d + (on ? "off" : "on"), d + (on ? "on" : "off"));
}
function worker(h) {
  const p = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "worker", h, h === "pi" ? entry : dsh],
    { cwd, env },
  );
  const r = readline
    .createInterface({ input: p.stdout })
    [Symbol.asyncIterator]();
  return {
    kill: () => p.kill(),
    async send(mode) {
      const t = performance.now();
      p.stdin.write(mode + "\n");
      const line = await r.next();
      if (line.done) throw Error("worker");
      return [performance.now() - t, ...JSON.parse(line.value)];
    },
  };
}
async function cold(mode) {
  const t = performance.now();
  const p = spawn(gate, [process.execPath, hook, "--daily"], { cwd, env });
  let err = "";
  p.stderr.on("data", (x) => (err += x));
  p.stdin.on("error", () => {});
  p.stdin.end(
    JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      cwd,
      prompt: "unique.ts:1",
    }),
  );
  let out = "";
  for await (const b of p.stdout) out += b;
  let diag;
  try {
    diag = JSON.parse(err.split("\n").find((x) => x.startsWith("{")));
  } catch {}
  const stages = {};
  for (const l of err.split("\n")) {
    const m = /^([a-z]+)(?: (\d+))?$/.exec(l);
    if (m && m[1] !== "group") stages[m[1]] = Number(m[2] || 0);
  }
  if (stages.main) diag = { ...(diag ?? { reason: "unseen" }), stages };
  return [
    performance.now() - t,
    mode !== "observe" && out.includes("Fast evidence"),
    diag ?? { reason: "unseen" },
  ];
}
try {
  for (const type of process.argv.slice(3).length
    ? process.argv.slice(3)
    : ["antigravity", "dsh-acp", "dsh", "codex", "pi"])
    for (const c of process.env.CONCURRENCY
      ? [Number(process.env.CONCURRENCY)]
      : [1, 4, 20]) {
      const h = type === "dsh-acp" ? "dsh" : type,
        actual = type === "dsh-acp" || h === "antigravity",
        short = actual || h === "codex";
      const pool = actual
        ? await Promise.all(Array.from({ length: c }, () => acp(instrument, h)))
        : Array.from({ length: c }, () =>
            short ? { send: (m) => cold(m), kill() {} } : worker(h),
          );
      if (!short) await Promise.all(pool.map((x) => x.send("off")));
      const modes = process.env.NOISE
        ? ["disabled", "baseline"]
        : process.env.SHORT
          ? ["disabled", "enabled"]
          : ["disabled", "enabled", "off", "observe"];
      const file = base + "daily/policy.json";
      const policy = JSON.parse(fs.readFileSync(file));

      for (let i = 0; i < Number(process.env.PAIRS || 200) / c; i++) {
        if (i && i % 10 === 0 && actual)
          await Promise.all(pool.map((x) => x.reset()));
        const row = {};
        for (const m of i % 2 ? [...modes].reverse() : modes) {
          enable(h, !["disabled", "baseline"].includes(m));
          policy[h].context = m !== "off";
          fs.writeFileSync(file, JSON.stringify(policy));
          const events = base + "stats-v1/" + h + "-0/events";
          const size = fs.statSync(events).size;
          row[m] = await Promise.all(pool.map((x) => x.send(m)));
          const b = fs.readFileSync(events).subarray(size);
          (row.captured ??= {})[m] = actual
            ? row[m].reduce((n, x) => n + x[2].receipt, 0)
            : b.toString().split("\n").length - 1;
        }
        console.log(
          JSON.stringify({
            type,
            c,
            i,
            captured: row.captured,
            row: {
              disabled: row.disabled,
              baseline: row.baseline,
              enabled: row.enabled,
              observe: row.observe,
              off: row.off,
            },
          }),
        );
      }
      pool.forEach((x) => x.kill());
    }
} finally {
  f.clean();
}
