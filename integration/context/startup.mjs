import { fixture, bridge } from "./fixture.mjs";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
const [base, gate] = process.argv.slice(2);
const f = fixture(),
  { cwd, env } = f;
const hook = ["user-prompt-submit", "--host", "codex"];
const node = process.execPath;
const variants = {
  old: [node, base, ...hook],
  current: [node, bridge, ...hook],
  gate: [gate, node, bridge],
};
async function sample([cmd, ...args], prompt, enabled = true) {
  const input = JSON.stringify({
    cwd,
    prompt,
    hook_event_name: "UserPromptSubmit",
  });
  const start = performance.now();
  const p = spawn(cmd, args, {
    cwd,
    env: enabled ? env : { ...env, AF_PILOT_CODEX: undefined },
    timeout: 2000,
  });
  let output = "";
  p.stdout.on("data", (b) => (output += b));
  p.stdin.on("error", (e) => {
    if (e.code !== "EPIPE") throw e;
  });
  p.stdin.end(input);
  const status = await new Promise((r) => p.on("close", r));
  const ms = performance.now() - start;
  return {
    ms,
    status,
    hit: output.includes("syntheticMarker42"),
    empty: output.trim() === "{}",
  };
}
try {
  f.enable("codex", "context", ["unique.ts"]);
  for (const [key, args] of Object.entries({
    runtime: [node, "-e", ""],
    load: [node, bridge, "pilot-status", "codex"],
    ...variants,
  })) {
    const first = await sample(args, "你好");
    console.log(key, "first", first.ms.toFixed(2));
  }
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
  for (const width of process.argv.includes("--stress") ? [20] : [1, 4]) {
    const stats = {};
    for (let i = 0; i < 40; i += width) {
      const cases = { ...variants };
      if (width === 1)
        Object.assign(cases, {
          runtime: [node, "-e", ""],
          load: [node, bridge, "pilot-status", "codex"],
        });
      for (const [key, args] of Object.entries(cases)) {
        for (const [label, prompt] of Object.entries({
          ordinary: ordinary[i % 8],
          anchor: "unique.ts:1",
          off: "unique.ts:1",
        })) {
          if ((key === "runtime" || key === "load") && label !== "ordinary")
            continue;
          const rows = (stats[key + "-" + label] ??= []);
          rows.push(
            ...(await Promise.all(
              Array.from({ length: width }, (_, j) =>
                sample(
                  args,
                  label === "ordinary" ? ordinary[(i + j) % 8] : prompt,
                  label !== "off",
                ),
              ),
            )),
          );
        }
      }
    }
    for (const [key, rows] of Object.entries(stats)) {
      rows.sort((a, b) => a.ms - b.ms);
      console.log(
        width,
        key,
        ...[0.5, 0.95, 1].map((p) =>
          rows[Math.ceil(rows.length * p) - 1].ms.toFixed(2),
        ),
        rows.filter((r) => r.ms >= 200).length,
        rows.filter((r) => r.hit !== key.endsWith("anchor")).length,
        rows.filter((r) => r.status !== 0).length,
      );
    }
  }
  for (const prompt of [
    "function target",
    "target()",
    "函数 target",
    "unique.ts:1",
  ])
    assert.ok((await sample(variants.gate, prompt)).hit);
  const slow = f.home + "/slow.mjs";
  fs.writeFileSync(slow, "setTimeout(()=>{},2000)");
  const timeout = await sample([gate, node, slow], "unique.ts");
  console.log("deadline", timeout);
  assert.ok(timeout.empty && timeout.ms < 500);
} finally {
  f.clean();
}
