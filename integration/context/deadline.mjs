// macOS. The -DAF_GATE_TEST build reports only fixed stages on stderr.
// Keep group IDs in memory for liveness checks. Never persist a hook payload.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fixture, bridge } from "./fixture.mjs";
const [trace, release, oldGate, oldBridge, alternate] = process.argv.slice(2);
const f = fixture();
const { cwd, env } = f;
const clock = () => Number(process.hrtime.bigint()) / 1e6;
const node = process.execPath;
const ordinary = [
  "你好，继续讨论",
  "Explain this change.",
  "对比两种方案",
  "Compare (A) and (B).",
  "继续",
  "why?",
  "请再看一下",
  "Please summarize.",
];
const anchor = "unique.ts:1";
function alive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
    return false;
  }
}
async function run([gate, runtime, script], prompt) {
  const input = JSON.stringify({
    cwd,
    prompt,
    hook_event_name: "UserPromptSubmit",
  });
  const start = clock();
  const child = spawn(gate, [runtime, script], { cwd, env, timeout: 2000 });
  let output = "",
    err = "";
  child.stdout.on("data", (b) => (output += b));
  child.stderr.on("data", (b) => (err += b));
  child.stdin.on("error", (e) => {
    if (e.code !== "EPIPE") throw e;
  });
  child.stdin.end(input);
  const status = await new Promise((resolve) => child.on("close", resolve));
  const end = clock();
  const t = Object.fromEntries(
    [...err.matchAll(/^([a-z]+) (\d+)$/gm)].map((m) => [m[1], Number(m[2])]),
  );
  if (t.group && alive(t.group)) {
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!alive(t.group), "residual group");
  }
  assert.equal(status, 0);
  const hit = output.trim() !== "{}";
  if (hit) {
    const reply = JSON.parse(output).hookSpecificOutput;
    assert.equal(reply?.hookEventName, "UserPromptSubmit");
    assert.ok(reply.additionalContext.includes("syntheticMarker42"));
    assert.ok(
      JSON.parse(reply.additionalContext.split("\n")[1]).lines.some((l) =>
        l.includes("syntheticMarker42"),
      ),
    );
  }
  const alarm = err.split("\n").includes("alarm");
  const cancel = alarm || t.late || t.budget || t.gittimeout;
  function classify() {
    if (hit) return "hit";
    if (t.miss) return "miss";
    if (!t.main) return prompt === anchor ? "unknown" : "plain";
    if (t.childfailure) return "childfailure";
    if (t.denied) return "denied";
    if (t.invalid) return "invalid";
    if (t.gittimeout) return "gitTimeout";
    if (t.failure || t.exception) return "exception";
    if (t.late) return "late";
    if (!alarm) return t.budget ? "budget" : "unclassified";
    // Last checkpoint only. A missing checkpoint is not a Git error.
    if (!t.spawned) return "alarm-spawn";
    if (!t.ready) return "alarm-beforeReady";
    if (!t.input) return "alarm-stdin";
    if (!t.authorized) return "alarm-grant";
    if (!t.indexdone) return "alarm-index";
    if (!t.ignoredone) return "alarm-ignore";
    return t.offer ? "alarm-afterOffer" : "alarm-files";
  }
  const reason = classify();
  const timing = {
    total: end - start,
    entry: t.main - start,
    spawn: t.spawned - t.spawn,
    ready: t.ready - t.spawned,
    grant: t.authorized - t.grant,
    git: t.ignoredone - t.index,
    exit: end - t.done,
    afterDeadline: end - t.main - 175,
  };
  return {
    reason,
    hit,
    cancel: !!cancel,
    over: end - start >= 200,
    timing,
    group: !!t.group,
  };
}
function summary(rows) {
  const count = (fn) => rows.filter(fn).length;
  const stages = {};
  for (const k of Object.keys(rows[0].timing)) {
    const a = rows
      .filter((r) => k !== "afterDeadline" || r.cancel)
      .map((r) => r.timing[k])
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    if (a.length)
      stages[k] = [
        a.length,
        ...[0.5, 0.95].map((q) => +a[Math.ceil(a.length * q) - 1].toFixed(2)),
      ];
  }
  const reasons = {};
  for (const r of rows) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  return {
    hit: count((r) => r.hit),
    cancel: count((r) => r.cancel),
    other: count(
      (r) =>
        !r.cancel && !r.hit && !["miss", "unknown", "plain"].includes(r.reason),
    ),
    unknown: count((r) => r.reason === "unknown"),
    overSlowEntry: count((r) => r.over && r.timing.entry >= 25),
    over: count((r) => r.over),
    groups: count((r) => r.group),
    reasons,
    stages,
  };
}
try {
  const auth = f.enable("codex", "context", ["unique.ts"]);
  const variants = { trace: [trace, node, bridge] };
  if (oldGate && oldBridge) variants.previous = [oldGate, node, oldBridge];
  if (release) variants.release = [release, node, bridge];
  if (alternate) {
    variants.alternate = [trace, alternate, bridge];
    variants.altRelease = [release, alternate, bridge];
  }
  for (const [name, args] of Object.entries(variants)) {
    const first = await run(args, ordinary[0]);
    console.log(name, "first", first.timing.total.toFixed(2));
    assert.ok(!first.hit);
  }
  const fake = f.home + "/probe.mjs";
  for (const [label, source] of [
    ["childfailure", 'process.stdout.write("{}");process.exitCode=7'],
    ["invalid", 'process.stdout.write("{")'],
    ["partial", 'process.stdout.write("{");setTimeout(()=>{},2000)'],
    [
      "descendant",
      'import {spawn} from "node:child_process";import fs from "node:fs";const child=spawn("/bin/sleep",["4"]);child.on("spawn",()=>fs.writeFileSync("spawned","1"));setTimeout(()=>{},4000)',
    ],
  ]) {
    fs.writeFileSync(fake, source);
    const row = await run([trace, node, fake], anchor);
    assert.ok(!row.hit && row.group);
    assert.ok(
      ["invalid", "childfailure"].includes(label)
        ? row.reason === label
        : row.cancel,
    );
    if (label === "descendant") assert.ok(fs.existsSync(cwd + "/spawned"));
    console.log(label, row.reason, row.timing.total.toFixed(2));
  }
  fs.chmodSync(auth, 0o644);
  assert.equal((await run(variants.trace, anchor)).reason, "denied");
  fs.chmodSync(auth, 0o600);
  for (const width of [1, 4, 20]) {
    const samples = {};
    for (let i = 0; i < 40; i += width) {
      for (const [name, args] of Object.entries(variants)) {
        for (const label of ["ordinary", "anchor"]) {
          const rows = (samples[name + "-" + label] ??= []);
          rows.push(
            ...(await Promise.all(
              Array.from({ length: width }, (_, j) =>
                run(args, label === "anchor" ? anchor : ordinary[(i + j) % 8]),
              ),
            )),
          );
        }
      }
    }
    for (const [key, rows] of Object.entries(samples)) {
      const result = summary(rows);
      console.log(width, key, JSON.stringify(result));
      if (key.endsWith("ordinary")) assert.equal(result.hit, 0);
      if (width === 1 && key === "trace-anchor") assert.equal(result.hit, 40);
    }
  }
} finally {
  f.clean();
}
