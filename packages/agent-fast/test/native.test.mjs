import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fixture, dist } from "../../../integration/context/fixture.mjs";

for (const host of ["dsh", "pi"])
  test(
    host + " native daily permissions, session binding and revocation",
    { skip: process.platform !== "darwin" },
    (t) => {
      const { home, cwd, env, clean } = fixture();
      t.after(clean);
      const entry =
        dist + (host === "pi" ? "agent-fast-daily.mjs" : "dsh-plugin.mjs");
      const key = (p) => {
        const s = fs.statSync(p);
        return s.dev + ":" + s.ino;
      };
      const dir = home + "/.local/share/agent-fast/daily";
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const policy = dir + "/policy.json";
      fs.writeFileSync(
        policy,
        JSON.stringify({
          version: 1,
          [host]: {
            entry: { logs: entry, context: entry },
            logs: true,
            context: true,
          },
          roots: [
            {
              path: cwd,
              id: key(cwd),
              git: key(cwd + "/.git"),
              logs: true,
              context: true,
            },
          ],
        }),
        { mode: 0o600 },
      );
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
    import * as plugin from '${entry}';
    import assert from "node:assert/strict";
    import fs from "node:fs";
    let id="A",tool,handler,approved=false;
    const cwd=process.cwd(),pi="${host}"==="pi";
    const ctx={cwd,hasUI:true,sessionManager:{getSessionId:()=>id},ui:{confirm:()=>approved}};
    if(pi) plugin.default({on:(name,fn)=>handler=fn,registerTool:t=>tool=t,getActiveTools:()=>["bash"]});
    else tool=plugin.buildDshToolDefinitions().definitions.find(t=>t.name==="run_checks");
    const call=async args=>pi?(await tool.execute("id",args,null,null,ctx)).content[0].text:(await tool.execute(args,{agent:{session:{id,header:{cwd}}}})).text;
    if(pi) {
      const ask=prompt=>handler({messageType:"user",prompt},ctx);
      assert.equal(ask("ordinary"),undefined);
      assert.equal(ask("secret.ts:1"),undefined);
      assert.equal(ask("../unique.ts:1"),undefined);
      assert.match(ask("unique.ts:1").message.content,/Fast evidence/);
      await assert.rejects(call({commands:[{command:"touch bad"}]}));
      approved=true;
    }
    const out=await call({commands:[{command:"yes repeated | head -n 800; exit 7"}]});
    const args=JSON.parse(out.match(/run_checks (\\{.*\\})/)[1]);
    assert.ok(JSON.parse(await call(args)).next);
    await assert.rejects(call({...args,commands:[{command:"touch bad"}]}));
    assert.ok(!fs.existsSync("bad"));
    id="B"; await assert.rejects(call(args));
    fs.unlinkSync('${policy}'); id="A";
    await assert.rejects(call(args));
  `,
        ],
        { cwd, env, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
    },
  );
