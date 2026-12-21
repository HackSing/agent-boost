import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { fixture } from "../../../integration/context/fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

test(
  "in-memory Fast ledger separates execution, failed check and repeated page",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture();
    t.after(f.clean);
    const { cwd, env, home } = f;
    const p = home + "/isolated.mjs",
      dir = home + "/.local/share/agent-fast/daily";
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = (p) => {
      let s = fs.statSync(p);
      return s.dev + ":" + s.ino;
    };
    fs.writeFileSync(
      dir + "/policy.json",
      JSON.stringify({
        version: 1,
        codex: { logs: true, context: true, entry: { logs: p, context: p } },
        roots: [
          {
            id: key(cwd),
            git: key(cwd + "/.git"),
            path: cwd,
            logs: true,
            context: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    await build({
      platform: "node",
      format: "esm",
      bundle: true,
      outfile: p,
      stdin: {
        resolveDir: path.dirname(fileURLToPath(import.meta.url)),
        contents: `
 import {observe,attempt} from "../src/core/measure.ts"
 import {evidence} from "../src/core/evidence.ts"
 import {replayPage} from "../src/core/replay.ts"
 import {runChecks} from "../src/engine/tools/run-checks.ts"
 import assert from "node:assert/strict"
 const events=[],cwd=process.cwd()
 await observe.run((kind,row)=>events.push({kind,...row}),async()=>{
 assert.equal(evidence("codex",cwd,"ordinary"),undefined)
 assert.equal(evidence("codex",cwd,"secret.ts:1"),undefined)
 const msg=evidence("codex",cwd,"unique.ts:1")
 assert.ok(msg)
 assert.equal(evidence("codex",cwd,"unique.ts:1",[msg]),undefined)
 const args={commands:[{command:"echo head; yes repeat | head -n 800; echo tail; exit 7"}],cwd}
 const out=await attempt("codex",cwd,"run_checks",args,()=>runChecks(args,undefined,"codex"))
 const id=JSON.parse(out.text.match(/run_checks (.*?);/)[1]).replay
 let offset=0
 const read=()=>attempt("codex",cwd,"run_checks",{commands:[],replay:id},async()=>replayPage("codex",cwd,id,offset))
 do{offset=(await read()).next}while(offset!==null)
 offset=0;await read()
 })
 assert.equal(events.filter(x=>x.executed===1&&x.failed===1).length,1)
 assert.equal(events.filter(x=>x.generated).length,1)
 assert.equal(events.filter(x=>x.filtered).length,1)
 assert.equal(events.filter(x=>x.duplicate).length,1)
 assert.equal(events.filter(x=>x.kind==="page").length,4)
 assert.equal(events.at(-1).pageUnique,0)
 `,
      },
    });
    const out = spawnSync(process.execPath, [p, "--daily"], {
      cwd,
      env,
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    assert.ok(!fs.existsSync(home + "/.local/share/agent-fast/stats-v1"));
  },
);
