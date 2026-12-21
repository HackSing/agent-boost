import { fixture, dist } from "./fixture.mjs";
import fs from "node:fs";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
const bin =
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
const turns = process.argv.includes("--turns");
const seen = [];
const control = process.argv.includes("--control");
const f = fixture();
let resultBytes = 0,
  together = false;
let sent = false;
let marker = false,
  original = false,
  tool = false,
  returned = false,
  count = 0;
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!req.url.endsWith("/messages")) {
    res.end('{"data":[]}');
    return;
  }
  if (turns && JSON.parse(body).tools?.length) seen.push(body);
  marker ||= body.includes("syntheticMarker42");
  original ||= body.includes("probe " + f.shape + ":1");
  together ||=
    body.includes("syntheticMarker42") &&
    body.includes("probe " + f.shape + ":1");
  for (const msg of JSON.parse(body).messages ?? []) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content)
      if (part.type === "tool_result" && part.tool_use_id === "call_1") {
        resultBytes = Buffer.byteLength(JSON.stringify(part.content));
      }
  }
  const name = JSON.parse(body).tools?.find((t) =>
    t.name.includes("run_checks"),
  )?.name;
  tool ||= !!name;
  returned ||=
    body.includes("last error") && body.includes("Replay (10 min max)");
  count++;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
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
      id: "msg_1",
      role: "assistant",
      type: "message",
      model: "deepseek-flash",
      content: [],
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  const call = !!name && !sent && process.argv.includes("--logs");
  if (call) sent = true;
  send("content_block_start", {
    index: 0,
    content_block: call
      ? { type: "tool_use", id: "call_1", name, input: {} }
      : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: call
      ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({
            commands: [
              {
                command: "yes repeated | head -n 600; echo last error; exit 7",
              },
            ],
          }),
        }
      : { type: "text_delta", text: "ok" },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  });
  send("message_stop", {});
  res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
try {
  const { env, cwd, home } = f;
  const mcp = process.argv.includes("--mcp");
  const logs = process.argv.includes("--logs");
  if (!control) f.enable(mcp ? "dsh_mcp" : "dsh", logs ? "logs" : "context");
  Object.assign(env, {
    DSH_HOME: home + "/.dsh",
    DEEPSEEK_API_KEY: "local-dummy",
    DEEPSEEK_BASE_URL: "http://127.0.0.1:" + server.address().port,
  });
  execFileSync(
    "node",
    [
      dist + "agent-fast.mjs",
      "install",
      "--targets",
      "dsh",
      "--dsh-transport",
      mcp ? "mcp" : "native",
    ],
    { env, cwd },
  );
  const config = execFileSync(bin, ["headless", "--dump-config"], {
    env,
    cwd,
    encoding: "utf8",
  });
  console.log({ registered: config.includes("agent-fast") });
  let session;
  for (let i = 0; i < (turns ? 4 : 1); i++) {
    if (i === 2) fs.writeFileSync(cwd + "/" + f.shape, "// updatedMarker");
    if (i === 3) {
      fs.writeFileSync(cwd + "/" + f.shape, "// revokedMarker");
      fs.unlinkSync(env.AF_PILOT_DSH);
    }
    const child = spawn(
      bin,
      [
        "headless",
        ...(turns ? ["--json"] : []),
        ...(session ? ["--session-id", session] : []),
        "--approval-policy",
        "never",
        "probe " + f.shape + ":1",
      ],
      { env, cwd, timeout: 12000 },
    );
    child.stdin.end();
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    const code = await new Promise((r) => child.on("close", r));
    if (turns) {
      if (!session) session = out.match(/session-[\w-]+/)?.[0];
      if (!session) throw Error(out.slice(0, 300));
      console.log(
        i,
        seen.at(-1)?.match(/syntheticMarker42/g)?.length,
        seen.at(-1)?.includes("updatedMarker"),
        seen.at(-1)?.includes("revokedMarker"),
      );
    }
    console.log({
      code,
      count,
      original,
      marker,
      tool,
      returned,
      resultBytes,
      together,
    });
    if (
      code !== 0 ||
      !original ||
      (!logs && !mcp && !control && !together) ||
      !tool ||
      (logs && (!resultBytes || returned === control)) ||
      (control && marker)
    ) {
      console.error(
        err
          .split("\n")
          .filter((l) => /fail|error|warn|denied/i.test(l))
          .slice(-4)
          .map((l) => l.slice(0, 160)),
      );
      process.exitCode = 1;
    }
  }
  if (
    turns &&
    !(
      seen.length === 4 &&
      seen[0].includes("syntheticMarker42") &&
      seen[1].match(/syntheticMarker42/g)?.length === 1 &&
      seen[2].includes("updatedMarker") &&
      !seen[3].includes("revokedMarker")
    )
  )
    throw Error("turns");
} finally {
  server.close();
  f.clean();
}
