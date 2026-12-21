import { fixture, bridge, dist } from "./fixture.mjs";
import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import readline from "node:readline";
const f = fixture();
const { env, cwd } = f;
const turns = process.argv.includes("--turns");
const gate = process.env.CONTEXT_GATE;
const stall = process.argv.includes("--stall");
const seen = [];
const logs = process.argv.includes("--logs");
const control = process.argv.includes("--control");
if (!control) f.enable("codex", logs ? "logs" : "context");
let resultBytes = 0,
  returned = false,
  sent = false;
let exact = false;
let requests = 0,
  marker = false,
  original = false;
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests++;
  if (stall) {
    const items = JSON.parse(body).input ?? [];
    exact ||= items.some(
      (item) =>
        item.role === "user" &&
        Array.isArray(item.content) &&
        item.content.some((part) => part.text === "probe " + f.shape + ":1"),
    );
    if (body.includes("partialEvidence")) throw Error("partial hook output");
  }
  if (turns) {
    console.log(
      req.url,
      body.includes("summary-probe"),
      body.includes("syntheticMarker42"),
      body.includes("updatedMarker"),
      body.includes("revokedMarker"),
    );
    seen.push(body);
  }
  marker ||= body.includes("syntheticMarker42");
  original ||= body.includes("probe " + f.shape + ":1");
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (logs) {
    const payload = JSON.parse(body);
    const item = payload.input?.find(
      (x) => x.type === "function_call_output" && x.call_id === "call_1",
    );
    if (item) {
      resultBytes = Buffer.byteLength(JSON.stringify(item.output));
      returned =
        JSON.stringify(item.output).includes("Replay (10 min max)") &&
        JSON.stringify(item.output).includes("last error");
    }
    const name = payload.tools.find((t) =>
      t.name?.includes("run_checks"),
    )?.name;
    if (!sent) {
      sent = true;
      const call = {
        type: "function_call",
        namespace: "mcp__agent_fast",
        name: name ?? "run_checks",
        call_id: "call_1",
        id: "fc_1",
        arguments: JSON.stringify({
          cwd,
          commands: [
            { command: "yes repeated | head -n 600; echo last error; exit 7" },
          ],
        }),
      };
      res.write(
        "data: " +
          JSON.stringify({ type: "response.created", response: { id: "r1" } }) +
          "\n\n",
      );
      res.write(
        "data: " +
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: { ...call, arguments: "" },
          }) +
          "\n\n",
      );
      res.write(
        "data: " +
          JSON.stringify({
            type: "response.output_item.done",
            output_index: 0,
            item: call,
          }) +
          "\n\n",
      );
      res.end(
        "data: " +
          JSON.stringify({
            type: "response.completed",
            response: { id: "r1", status: "completed", output: [call] },
          }) +
          "\n\n",
      );
      return;
    }
  }
  if (turns) {
    const item = {
      type: "message",
      id: "msg_" + requests,
      role: "assistant",
      content: [{ type: "output_text", text: "summary-probe" }],
    };
    res.end(
      [
        { type: "response.created", response: { id: "r" + requests } },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { id: "r" + requests, status: "completed", output: [item] },
        },
      ]
        .map((x) => "data: " + JSON.stringify(x) + "\n\n")
        .join(""),
    );
    return;
  }
  res.end(
    'data: {"type":"response.created","response":{"id":"r"}}\n\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n',
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const home = env.CODEX_HOME;
  fs.mkdirSync(home);
  const childScript = stall ? home + "/stall.mjs" : bridge;
  if (stall) {
    if (
      !gate ||
      !process.argv.includes("--app-server") ||
      logs ||
      turns ||
      control
    )
      throw Error("use CONTEXT_GATE and --app-server --stall only");
    fs.writeFileSync(
      childScript,
      `import fs from "node:fs";
fs.writeFileSync("started","1");
process.stdout.write('{"hookSpecificOutput":{"additionalContext":"partialEvidence');
setTimeout(()=>fs.writeFileSync("late","1"),2000);`,
    );
  }
  const command = gate
    ? [gate, process.execPath, childScript]
        .map((s) => "'" + s.replaceAll("'", "'\\''") + "'")
        .join(" ")
    : '"' +
      process.execPath +
      '" "' +
      bridge +
      '" user-prompt-submit --host codex';
  const hook = { async: false, command, timeout: 2, type: "command" };
  const hash = createHash("sha256")
    .update(JSON.stringify({ event_name: "user_prompt_submit", hooks: [hook] }))
    .digest("hex");
  fs.writeFileSync(
    home + "/hooks.json",
    JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [hook] }] } }),
  );
  fs.writeFileSync(
    home + "/config.toml",
    [
      'model_provider="localprobe"',
      'model="gpt-5.4"',
      "check_for_update_on_startup=false",
      ...(logs
        ? [
            "[mcp_servers.agent-fast]",
            "command=" + JSON.stringify(process.execPath),
            "args=" +
              JSON.stringify([
                dist + "mcp-server.mjs",
                "--host",
                "codex",
                "--tools",
                "run_checks",
              ]),
            'env_vars=["AF_PILOT_CODEX"]',
            'default_tools_approval_mode="approve"',
          ]
        : []),
      "[model_providers.localprobe]",
      'name="probe"',
      'wire_api="responses"',
      'base_url="http://127.0.0.1:' + server.address().port + '/v1"',
      '[projects."' + cwd + '"]',
      'trust_level="trusted"',
      '[hooks.state."' + home + '/hooks.json:user_prompt_submit:0:0"]',
      "enabled=true",
      'trusted_hash="sha256:' + hash + '"',
    ].join("\n"),
  );
  if (process.argv.includes("--app-server")) {
    const child = spawn("codex", ["app-server"], { cwd, env, timeout: 15000 });
    const send = (id, method, params) =>
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    child.stderr.resume();
    send(1, "initialize", { clientInfo: { name: "probe", version: "1" } });
    let threadId,
      stage = 0;
    const next = () =>
      send(10 + stage, "turn/start", {
        threadId,
        input: [{ type: "text", text: "probe " + f.shape + ":1" }],
      });
    try {
      for await (const line of readline.createInterface({
        input: child.stdout,
      })) {
        const msg = JSON.parse(line);
        if (msg.error) throw Error(msg.error.message);
        if (msg.id === 1)
          send(2, "thread/start", {
            cwd,
            ephemeral: true,
            approvalPolicy: "never",
            sandbox: "read-only",
          });
        if (msg.id === 2) {
          threadId = msg.result.thread.id;
          next();
        }
        if (msg.method === "turn/completed") {
          if (!turns || stage === 3) break;
          stage++;
          if (stage === 1) {
            send(5, "thread/compact/start", { threadId });
            continue;
          }
          fs.writeFileSync(
            cwd + "/" + f.shape,
            stage === 2 ? "// updatedMarker" : "// revokedMarker",
          );
          if (stage === 3) fs.unlinkSync(env.AF_PILOT_CODEX);
          next();
        }
      }
      if (
        turns &&
        !(
          stage === 3 &&
          seen.length === 4 &&
          seen[2].includes("summary-probe") &&
          !seen[2].includes("syntheticMarker42") &&
          seen[2].includes("updatedMarker") &&
          seen[3].match(/updatedMarker/g)?.length === 1 &&
          !seen.some((s) => s.includes("revokedMarker"))
        )
      )
        throw Error("turns");
      if (
        stall &&
        (!exact ||
          !fs.existsSync(cwd + "/started") ||
          fs.existsSync(cwd + "/late") ||
          marker)
      )
        throw Error("stall did not preserve the original input");
      console.log({
        ...(stall ? { exact } : {}),
        channel: "app-server",
        requests,
        original,
        marker,
        resultBytes,
        returned,
      });
      if (
        !original ||
        (!stall &&
          (logs ? !resultBytes || returned === control : marker === control))
      )
        process.exitCode = 1;
    } finally {
      child.kill();
    }
  } else {
    const child = spawn(
      "codex",
      [
        "exec",
        "--ephemeral",
        "--sandbox",
        "read-only",
        "probe " + f.shape + ":1",
      ],
      { cwd, env, timeout: 12000 },
    );
    child.stdin.end();
    child.stdout.resume();
    let err = "";
    child.stderr.on("data", (b) => (err += b));
    const code = await new Promise((resolve) => child.on("exit", resolve));
    console.log({ code, requests, original, marker, resultBytes, returned });
    if (
      !original ||
      (logs ? !resultBytes || returned === control : marker === control)
    ) {
      console.error(
        err
          .split("\n")
          .filter((l) => /error|hook|warning/i.test(l))
          .slice(-5)
          .map((l) => l.slice(0, 140)),
      );
      process.exitCode = 1;
    }
  }
} finally {
  server.close();
  f.clean();
}
