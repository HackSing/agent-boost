import { fixture, bridge } from "./fixture.mjs";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const f = fixture();
const { home, cwd, env } = f;
const base = home + "/.gemini/config",
  plugin = base + "/plugins/agent-fast";
const command =
  "echo 1 >> calls; echo first_failure; yes repeated | head -n 600; echo last_error; exit 7";
const args = { cwd, outputMode: "compact", commands: [{ command }] };
const exec = (bin, argv, input) =>
  execFileSync(bin, argv, {
    env,
    cwd,
    input,
    encoding: "utf8",
    timeout: 15000,
  });
const install = (...args) =>
  JSON.parse(
    exec(process.execPath, [
      fileURLToPath(new URL("../../installer/cli.mjs", import.meta.url)),
      ...args,
      "--home",
      home,
      "--apply",
      "--json",
    ]),
  );
let mode,
  sent = false;
const requests = [];
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const b of req) body += b;
  const payload = JSON.parse(body);
  const tools =
    payload.tools
      ?.flatMap((t) => t.functionDeclarations ?? [])
      .map((d) => d.name)
      .filter((n) => n.includes("run_checks")) ?? [];
  const call = mode === "logs" && !sent && tools.length === 1;
  if (call) sent = true;
  requests.push({
    mode,
    tools,
    original: body.includes("probe " + f.shape + ":1"),
    markers: body.match(/syntheticMarker42/g)?.length ?? 0,
    replay: body.includes("Replay (10 min max)"),
  });
  const output = payload.contents
    ?.flatMap((c) => c.parts)
    .find((p) => p.functionResponse)?.functionResponse.response.output;
  if (output) requests.at(-1).output = output;
  const parts = call
    ? [
        {
          functionCall: {
            name: tools[0],
            args: { ...args, toolSummary: "Run fixture" },
          },
        },
      ]
    : [{ text: "OK." }];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    "data: " +
      JSON.stringify({
        candidates: [
          { content: { role: "model", parts }, finishReason: "STOP" },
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
async function run(name, ...extra) {
  mode = name;
  sent = false;
  const start = requests.length;
  const child = spawn(
    "agy",
    [
      "--no-server",
      "--settings",
      '{"modelProvider":"gemini","permissions":{"allow":["mcp(agent-fast_fast/run_checks)"]}}',
      "--print-timeout",
      "10s",
      ...extra,
      "-p",
      "probe " + f.shape + ":1",
    ],
    { cwd, env, timeout: 15000, stdio: ["ignore", "ignore", "inherit"] },
  );
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
  const row = requests.at(-1);
  assert.ok(requests.length > start && row.original);
  assert.equal(row.tools.length, 1);
  const { output, ...info } = row;
  console.log(info, output && Buffer.byteLength(JSON.stringify(output)));
  return row;
}
try {
  fs.mkdirSync(base + "/plugins/agy-fast", { recursive: true });
  fs.writeFileSync(
    base + "/plugins/agy-fast/plugin.json",
    '{"name":"agy-fast","version":"0.3.5"}',
  );
  fs.writeFileSync(
    base + "/plugins/agy-fast/mcp_config.json",
    '{"mcpServers":{"fast":{"command":"false"}}}',
  );
  const original =
    '{"plugins":{"agent-fast":{"enabled":false},"agy-fast":{"enabled":true},"swarm":{"enabled":true}}}';
  fs.writeFileSync(base + "/config.json", original);
  const list = () => exec("agy", ["plugin", "list"]);
  assert.match(list(), /agy-fast \(enabled/);
  const { id } = install(
    "install",
    "--host",
    "antigravity",
    "--module",
    "fast",
    "--replace-agy-fast",
  );
  assert.match(list(), /agent-fast \(enabled/);
  assert.doesNotMatch(list(), /agy-fast \(enabled/);
  const mcp = JSON.parse(fs.readFileSync(plugin + "/mcp_config.json"))
    .mcpServers.fast;
  f.enable("antigravity", "logs", []);
  const data =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "run_checks", arguments: args },
    }) + "\n";
  const result = JSON.parse(
    exec(
      mcp.command,
      mcp.args.map((a) => a.replace("${PLUGIN_ROOT}", plugin)),
      data,
    ),
  ).result.content[0].text;
  assert.match(result, /exit=7.*first_failure.*x600.*last_error/s);
  function verify(result) {
    const key = result.match(/recall antigravity (\S+)/)[1];
    const pages = [];
    let offset = 0;
    do {
      const page = JSON.parse(
        exec(process.execPath, [
          bridge,
          "recall",
          "antigravity",
          key,
          String(offset),
        ]),
      );
      pages.push(Buffer.from(page.base64, "base64"));
      offset = page.next;
    } while (offset !== null);
    const record = JSON.parse(Buffer.concat(pages));
    assert.equal(
      Buffer.concat(
        record.frames.map((r) => Buffer.from(r[2], "base64")),
      ).toString(),
      "first_failure\n" + "repeated\n".repeat(600) + "last_error\n",
    );
  }
  verify(result);
  assert.equal(fs.readFileSync(cwd + "/calls", "utf8"), "1\n");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(env, {
    GEMINI_API_KEY: "dummy",
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + server.address().port,
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1",
  });
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(
    base + "/hooks.json",
    JSON.stringify({
      evidence: {
        PreInvocation: [
          {
            type: "command",
            command:
              quote(process.execPath) +
              " " +
              quote(bridge) +
              " pre-invocation --host antigravity",
          },
        ],
      },
    }),
  );
  const plain = await run("logs");
  assert.match(plain.output, /exit 7.*first_failure.*last_error/s);
  assert.equal(plain.replay, false);
  env.AF_PILOT_ANTIGRAVITY_ROOT = cwd;
  const pinned = await run("logs");
  assert.match(pinned.output, /exit=7.*first_failure.*x600.*last_error/s);
  assert.ok(pinned.replay);
  verify(pinned.output);
  assert.equal(fs.readFileSync(cwd + "/calls", "utf8"), "1\n".repeat(3));
  const auth = f.enable("antigravity", "context", [f.shape]);
  assert.equal((await run("context")).markers, 1);
  fs.appendFileSync(cwd + "/" + f.shape, "// syntheticMarker42\n");
  assert.equal((await run("resume", "--continue")).markers, 3);
  fs.unlinkSync(auth);
  assert.equal((await run("revoked", "--continue")).markers, 3);
  assert.equal((await run("fresh")).markers, 0);
  install("rollback", "--id", id);
  assert.equal(fs.readFileSync(base + "/config.json", "utf8"), original);
  assert.match(list(), /agy-fast \(enabled/);
  assert.ok(!fs.existsSync(plugin + "/plugin.json"));
  console.log("PASS migrated MCP direct replay and rollback");
} finally {
  server.close();
  f.clean();
}
