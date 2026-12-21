// Local synthetic ACP client. One disposable HOME per actual agy process.
import { fixture } from "./fixture.mjs";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import readline from "node:readline";
export async function acp(instrument, host) {
  const native = host === "dsh";
  const { home, cwd, env, clean } = fixture();
  const bin = native
    ? "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
    : JSON.parse(
        fs.readFileSync(
          process.env.HOME + "/.local/share/agent-fast/daily/policy.json",
        ),
      ).agy;
  const hook = instrument(native ? "dsh-plugin.mjs" : "hook-bridge.mjs", home);
  const put = (p, v) => {
    fs.mkdirSync(p.slice(0, p.lastIndexOf("/")), {
      recursive: true,
      mode: 448,
    });
    fs.writeFileSync(p, JSON.stringify(v), { mode: 384 });
  };
  const key = (p) => {
    const s = fs.statSync(p);
    return s.dev + ":" + s.ino;
  };
  const root = {
    path: cwd,
    id: key(cwd),
    git: key(cwd + "/.git"),
    context: true,
    logs: false,
  };
  const policy = {
    version: 1,
    roots: [root],
    agy: bin,
    [host]: { context: true, entry: { context: hook } },
  };
  const base = home + "/.local/share/agent-fast/",
    file = base + "daily/policy.json",
    folder = base + "stats-v1/" + host + "-0/";
  put(file, policy);
  put(home + "/.agent-fast-downstreams/projects.json", {
    projects: [{ path: cwd }],
  });
  fs.mkdirSync(folder, { recursive: true, mode: 448 });
  fs.writeFileSync(folder + "events", "", { mode: 384 });
  fs.writeFileSync(folder + "off", root.id + " " + root.git, { mode: 384 });
  if (native) {
    put(home + "/.dsh/cordis.patch.yml", [
      {
        insert: [
          {
            id: "agent-fast-dsh",
            name: "./dsh-plugin.mjs",
            config: {
              profile: "default",
              snapshot: false,
              interceptPwsh: false,
            },
          },
        ],
      },
    ]);
    fs.renameSync(hook, home + "/.dsh/dsh-plugin.mjs");
    policy.dsh.entry.context = home + "/.dsh/dsh-plugin.mjs";
    put(file, policy);
  } else {
    put(home + "/.gemini/antigravity-cli/settings.json", {
      modelProvider: "gemini",
    });
    put(home + "/.gemini/config/hooks.json", {
      "agent-fast-context": {
        enabled: true,
        PreInvocation: [
          {
            type: "command",
            command:
              'exec "' +
              process.execPath +
              '" "' +
              hook +
              '" pre-invocation --host antigravity --daily',
            timeout: 2,
          },
        ],
      },
    });
  }
  let hits = 0,
    requests = 0;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const b of req) body += b;
    if (native && !req.url.split("?")[0].endsWith("/messages")) {
      res.end('{"data":[]}');
      return;
    }
    const parts = JSON.parse(body)[native ? "messages" : "contents"] ?? [];
    const text = JSON.stringify(parts);
    if (text.includes("unique.ts:1")) {
      requests++;
      hits = Math.max(
        hits,
        (text.match(/Fast evidence [0-9a-f]+/g) ?? []).length,
      );
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (native) {
      const send = (type, data) =>
        res.write(
          "event: " +
            type +
            "\ndata: " +
            JSON.stringify({ type, ...data }) +
            "\n\n",
        );
      send("message_start", {
        message: {
          id: "msg_" + requests,
          role: "assistant",
          type: "message",
          model: "deepseek-flash",
          content: [],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
      send("content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "ok" },
      });
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      });
      send("message_stop", {});
      res.end();
      return;
    }
    res.end(
      "data: " +
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "OK." }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 3,
            totalTokenCount: 103,
          },
        }) +
        "\n\n",
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  Object.assign(env, {
    GEMINI_API_KEY: "dummy",
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + port,
    TMPDIR: home,
    DSH_HOME: home + "/.dsh",
    DEEPSEEK_API_KEY: "dummy",
    DEEPSEEK_BASE_URL: "http://127.0.0.1:" + port,
  });
  const profile =
    '(version 1)(allow default)(deny file-write* (subpath "' +
    process.env.HOME +
    '"))(deny network-outbound)(allow network-outbound (remote ip "localhost:' +
    port +
    '"))';
  const t = performance.now();
  const p = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      profile,
      bin,
      ...(native
        ? ["--profile", "acp"]
        : [
            "acp",
            "--gemini-dir",
            home + "/.gemini",
            "--app-data-dir",
            "antigravity-cli",
            "--disable-telemetry",
          ]),
    ],
    { env, cwd },
  );
  p.stderr.resume();
  const lines = readline
    .createInterface({ input: p.stdout })
    [Symbol.asyncIterator]();
  let id = 0;
  async function call(method, params) {
    const timer = setTimeout(() => p.kill(), 30000);
    try {
      p.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
      );
      for (;;) {
        const l = await lines.next();
        if (l.done) throw Error("ACP exited");
        const msg = JSON.parse(l.value);
        if (msg.id !== id || msg.method) continue;
        if (msg.error) throw Error("ACP error " + msg.error.code);
        return msg.result;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  function kill() {
    p.kill();
    server.close();
    p.once("close", clean);
  }
  let session;
  try {
    await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    session = await call("session/new", { cwd, mcpServers: [] });
  } catch (e) {
    kill();
    throw e;
  }
  const startup = performance.now() - t;
  let first = true;
  return {
    kill,
    async reset() {
      session = await call("session/new", { cwd, mcpServers: [] });
      hits = 0;
    },
    async send(mode) {
      if (native)
        fs.writeFileSync(cwd + "/unique.ts", "// synthetic " + id + "\n");
      const on = !["disabled", "baseline"].includes(mode);
      if (fs.existsSync(folder + "on") !== on)
        fs.renameSync(
          folder + (on ? "off" : "on"),
          folder + (on ? "on" : "off"),
        );
      policy[host].context = mode !== "off";
      put(file, policy);
      fs.rmSync(home + "/diag", { force: true });
      const size = fs.statSync(folder + "events").size;
      const before = hits;
      requests = 0;
      const begin = performance.now();
      let failed = false;
      try {
        await call("session/prompt", {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "unique.ts:1" }],
        });
      } catch {
        failed = true;
      }
      const elapsed = performance.now() - begin;
      let diag = { reason: "unseen" };
      try {
        diag = JSON.parse(fs.readFileSync(home + "/diag"));
      } catch {}
      if (first) diag.startup = startup;
      first = false;
      const receipt = Number(fs.statSync(folder + "events").size > size);
      return [
        elapsed,
        mode !== "observe" && hits > before,
        { ...diag, requests, failed, receipt },
      ];
    },
  };
}
