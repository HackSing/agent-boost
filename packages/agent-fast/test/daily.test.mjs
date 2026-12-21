import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import {
  fixture,
  bridge,
  dist,
} from "../../../integration/context/fixture.mjs";

test(
  "daily evidence discloses structure only and replay is transient and process-bound",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = fixture();
    const { cwd, home, env } = f;
    t.after(f.clean);
    const dir = home + "/.local/share/agent-fast/daily";
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = (p) => {
      const s = fs.statSync(p);
      return s.dev + ":" + s.ino;
    };
    const server = dist + "mcp-server.mjs";
    const cfg = {
      version: 1,
      codex: {
        entry: { context: bridge, logs: server },
        context: true,
        logs: true,
      },
      roots: [
        {
          path: cwd,
          id: id(cwd),
          git: id(cwd + "/.git"),
          context: true,
          logs: true,
        },
      ],
    };
    const save = () =>
      fs.writeFileSync(dir + "/policy.json", JSON.stringify(cfg), {
        mode: 0o600,
      });
    save();
    const submit = (prompt, root = cwd) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [bridge, "user-prompt-submit", "--host", "codex", "--daily"],
          {
            cwd: root,
            env,
            input: JSON.stringify({
              cwd: root,
              prompt,
              hook_event_name: "UserPromptSubmit",
            }),
          },
        ),
      ).hookSpecificOutput?.additionalContext;
    const folder = home + "/.local/share/agent-fast/stats-v1/codex-0";
    const registry = home + "/.agent-fast-downstreams";
    fs.mkdirSync(registry);
    fs.writeFileSync(
      registry + "/projects.json",
      JSON.stringify({ projects: [{ path: cwd }] }),
      { mode: 0o600 },
    );
    assert.ok(submit("unique.ts:1"));
    assert.ok(!fs.existsSync(folder));
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = folder + "/events";
    fs.writeFileSync(file, "", { mode: 0o600 });
    fs.writeFileSync(folder + "/on", id(cwd) + " " + id(cwd + "/.git"), {
      mode: 0o600,
    });
    const events = () =>
      fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((v) => JSON.parse(v));
    // A slow permit used to discard an already generated Pi receipt.
    const pi = dist + "agent-fast-daily.mjs";
    cfg.pi = { entry: { context: pi, logs: pi }, context: true, logs: true };
    save();
    const piFolder = folder.replace("codex-0", "pi-0");
    fs.mkdirSync(piFolder, { mode: 0o700 });
    fs.copyFileSync(folder + "/on", piFolder + "/on");
    fs.writeFileSync(piFolder + "/events", "", { mode: 0o600 });
    const script = `
      import fs from "node:fs";
      import register from ${JSON.stringify(pi)};
      let ask;
      register({on(_,fn){ask=fn},registerTool(){}});
      const stat=fs.statSync;
      let delayed=false;
      fs.statSync=(p,...args)=>{
        if(String(p).endsWith("/pi-0/on")){
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4);
          delayed=true;
        }
        return stat(p,...args);
      };
      if(!ask({messageType:"user",prompt:"unique.ts:1"},{cwd:process.cwd()})||!delayed)throw Error();
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env,
      cwd,
    });
    const slow = JSON.parse(fs.readFileSync(piFolder + "/events", "utf8"));
    assert.equal(slow.generated, 1);
    assert.ok(slow.us >= 4000);
    const original = submit("unique.ts:1");
    assert.match(original, /Fast evidence/);
    assert.doesNotMatch(original, /syntheticMarker42|target/);
    for (const text of [
      "hello",
      "same.ts",
      "../unique.ts",
      "secret.ts",
      "link.ts",
      "skip.ts",
      "function target",
    ])
      assert.equal(submit(text), undefined);
    assert.equal(submit("unique.ts:1", home), undefined);
    fs.appendFileSync(cwd + "/unique.ts", "// change\n");
    assert.notEqual(submit("unique.ts:1"), original);
    cfg.codex.context = false;
    save();
    assert.equal(submit("unique.ts:1"), undefined);
    function client() {
      const p = spawn(process.execPath, [server, "--host", "codex"], {
        cwd,
        env,
      });
      t.after(() => p.kill());
      const lines = readline
        .createInterface({ input: p.stdout })
        [Symbol.asyncIterator]();
      let id = 0;
      return async (args) => {
        p.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: ++id,
            method: "tools/call",
            params: { name: "run_checks", arguments: { cwd, ...args } },
          }) + "\n",
        );
        return JSON.parse((await lines.next()).value).result.content[0].text;
      };
    }
    const first = client(),
      second = client();
    const args = {
      commands: [
        {
          command:
            "echo x >> calls; echo first; yes repeat | head -n 800; echo last; exit 7",
        },
      ],
    };
    const text = await first(args);
    assert.match(text, /exit=7.*first.*x800.*last.*same MCP/s);
    const replay = text.match(/"replay":"([^"]+)"/)[1];
    const query = { commands: [], replay };
    assert.match(await second(query), /unavailable/);
    assert.match(await first({ ...args, replay }), /unavailable/);
    let offset = 0;
    const pages = [];
    do {
      const page = JSON.parse(await first({ ...query, offset }));
      pages.push(Buffer.from(page.base64, "base64"));
      offset = page.next;
    } while (offset !== null);
    assert.equal(pages.length, 3);
    await first({ ...query, offset: 0 });
    const rows = events();
    const commands = rows.filter((r) => r.kind === "run_checks");
    assert.equal(commands.length, 1);
    assert.equal(commands[0].executed, 1);
    assert.equal(commands[0].failed, 1);
    assert.equal(commands[0].exitNonzero, 1);
    assert.ok(commands[0].defaultBytes > commands[0].foldedBytes);
    const reads = rows.filter((r) => r.kind === "page");
    assert.equal(reads.length, 6);
    assert.equal(reads.at(-1).pageUnique, 0);
    assert.equal(commands[0].frameTotal, Buffer.concat(pages).length);
    assert.ok(reads.slice(0, 2).every((r) => !r.parent));
    assert.ok(reads.slice(2).every((r) => r.parent === commands[0].id));
    assert.deepEqual(
      reads.slice(2).map((r) => r.pageSeq),
      [1, 2, 3, 4],
    );
    assert.ok(reads.every((r) => r.pageWire > 0 && !r.executed));
    assert.equal(
      reads.reduce((n, r) => n + (r.pageUnique || 0), 0),
      Buffer.concat(pages).length,
    );
    assert.ok(rows.some((r) => r.generated));
    assert.ok(rows.some((r) => r.filtered));
    const serialized = JSON.stringify(rows);
    for (const term of [
      cwd,
      replay,
      "unique.ts",
      "repeat",
      "yes ",
      "syntheticMarker42",
    ])
      assert.ok(!serialized.includes(term));
    const record = JSON.parse(Buffer.concat(pages));
    assert.equal(
      Buffer.concat(
        record.frames.map((r) => Buffer.from(r[2], "base64")),
      ).toString(),
      "first\n" + "repeat\n".repeat(800) + "last\n",
    );
    assert.equal(fs.readFileSync(cwd + "/calls", "utf8"), "x\n");
    assert.deepEqual(fs.readdirSync(dir), ["policy.json"]);
    cfg.roots[0].logs = false;
    save();
    assert.match(await first(query), /unavailable/);
    assert.doesNotMatch(await first(args), /same MCP/);
    let n = events().length;
    fs.chmodSync(file, 0o644);
    await first({ commands: [{ command: "true" }] });
    assert.equal(events().length, n);
    fs.chmodSync(file, 0o600);
    await first({ commands: [{ command: "true" }] });
    assert.ok(events().at(-1).priorDrops);
    n = events().length;
    const pending = first({
      commands: [{ command: "touch started; sleep 0.3" }],
    });
    for (let i = 0; i < 50 && !fs.existsSync(cwd + "/started"); i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.ok(fs.existsSync(cwd + "/started"));
    fs.renameSync(folder + "/on", folder + "/off");
    await pending;
    assert.equal(events().length, n);
    fs.renameSync(folder + "/off", folder + "/on");
    fs.unlinkSync(file);
    fs.symlinkSync(folder + "/on", file);
    await first({ commands: [{ command: "true" }] });
    assert.equal(
      fs.readFileSync(folder + "/on", "utf8"),
      id(cwd) + " " + id(cwd + "/.git"),
    );
  },
);
