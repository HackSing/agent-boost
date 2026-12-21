// Warm shared engine, excluding host launch and model time. All data is synthetic.
import { createRequire } from "node:module";
import { fixture, dist } from "./fixture.mjs";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
const { buildSync } = createRequire(dist + "agent-fast.mjs")("esbuild");
const f = fixture();
try {
  const outfile = f.home + "/bench.mjs";
  buildSync({
    stdin: {
      contents:
        'export {evidence} from "./core/evidence.ts"; export {pilotStats} from "./core/pilot.ts"',
      resolveDir: dist + "../src",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
  });
  const { evidence, pilotStats } = await import(pathToFileURL(outfile));
  const source = Array.from(
    { length: 320 },
    (_, i) => "const sample" + i + " = " + i + ";",
  );
  fs.writeFileSync(f.cwd + "/unique.ts", source.join("\n"));
  const normal = [
    "你好",
    "继续讨论",
    "不用修改代码",
    "which approach is cheaper?",
    "compare the two options",
    "explain this change",
  ];
  for (const mode of ["off", "observe", "context"]) {
    delete process.env.AF_PILOT_CODEX;
    if (mode !== "off")
      process.env.AF_PILOT_CODEX = f.enable("codex", mode, ["unique.ts"]);
    for (const scenario of ["normal", "anchor"]) {
      const t = [];
      let injected = 0,
        correct = 0,
        maxBytes = 0;
      for (let i = 0; i < 300; i++) {
        const prompt =
          scenario === "normal"
            ? normal[i % normal.length]
            : "unique.ts:" + (i + 1);
        const start = performance.now();
        const output = evidence("codex", f.cwd, prompt);
        t.push(performance.now() - start);
        if (output) {
          injected++;
          if (output.includes(source[i])) correct++;
          maxBytes = Math.max(maxBytes, Buffer.byteLength(output));
        }
      }
      console.log({
        mode,
        scenario,
        injected,
        correct,
        maxBytes,
        p50: t.sort((a, b) => a - b)[149],
        p95: t[284],
        over200: t.filter((v) => v > 200).length,
      });
    }
  }
  console.log(pilotStats);
} finally {
  f.clean();
}
