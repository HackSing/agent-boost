import fs from "node:fs";
import os from "node:os";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fixture, dist, bridge } from "./fixture.mjs";
import { apply } from "../../packages/agent-fast/dist/dsh-plugin.mjs";
const read = (p) => JSON.parse(fs.readFileSync(p));
const list = read(
  os.homedir() + "/.agent-fast-downstreams/projects.json",
).projects;
const extra = process.argv
  .slice(2)
  .filter(
    (name) =>
      /^[a-zA-Z0-9_-]+$/.test(name) && !list.some((p) => p.name === name),
  );
const timings = {};
async function time(name, fn) {
  const start = performance.now();
  const value = await fn();
  (timings[name] ??= []).push(performance.now() - start);
  return value;
}
const command =
  "printf 'first failure\\n'; yes repeated | head -n 600; printf 'Caused by A\\nindependent B\\nlast error\\n'; exit 7";
const original =
  "first failure\n" +
  "repeated\n".repeat(600) +
  "Caused by A\nindependent B\nlast error\n";
async function run(project, host, bench = false) {
  const f = fixture();
  const { cwd, env } = f;
  const native = host === "dsh";
  const previous = process.env.AF_PILOT_DSH;
  const invoke = (script, args, input) =>
    execFileSync(process.execPath, [script, ...args], {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 3000,
    });
  try {
    // Mirror only the public harness version. No business files enter the sandbox.
    fs.mkdirSync(cwd + "/.docs-harness");
    fs.writeFileSync(
      cwd + "/.docs-harness/config.json",
      JSON.stringify({ version: project.version }),
    );
    const auth = f.enable(host, "context");
    const tools = {},
      listeners = {},
      events = [];
    if (native) {
      process.env.AF_PILOT_DSH = auth;
      apply(
        {
          on: (k, fn) => (listeners[k] = fn),
          tools: { register: (t) => (tools[t.name] = t) },
          effect: (f) => f(),
          logger: { warn() {} },
        },
        { snapshot: false, interceptPwsh: false },
      );
    }
    const agent = {
      session: {
        header: { cwd },
        surface: { nodes: [] },
        eventAt: (i) => events[i],
      },
    };
    async function prompt(text) {
      if (host === "antigravity") {
        const input = JSON.stringify({
          hookEventName: "PreInvocation",
          cwd,
          conversationId: "probe",
          rootConversationId: "probe",
          workspacePaths: [cwd],
          lastUserInput: text,
          invocationNum: 0,
        });
        return JSON.parse(
          invoke(bridge, ["pre-invocation", "--host", host], input),
        ).injectSteps?.[0].userMessage;
      }
      if (!native) {
        const input = JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          cwd,
          prompt: text,
        });
        return JSON.parse(
          invoke(bridge, ["user-prompt-submit", "--host", host], input),
        ).hookSpecificOutput?.additionalContext;
      }
      const user = {
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text }],
      };
      const decision = await listeners["agent/pre-step"](
        { agent },
        async () => ({ kind: "accept", messages: [user] }),
      );
      assert.deepEqual(decision.messages[0].content, [{ type: "text", text }]);
      if (decision.messages.length < 2) return;
      const data = decision.messages.at(-1);
      agent.session.surface.nodes.push(
        events.push({ type: "user/message", data }) - 1,
      );
      return data.content[0].text;
    }
    const supported = host !== "dsh_mcp";
    const check = (actual, expect) =>
      supported
        ? assert.match(actual, expect)
        : assert.equal(actual, undefined);
    for (let i = 0; i < (bench ? 35 : 1); i++) {
      agent.session.surface.nodes = [];
      assert.equal(
        await time(host + "-ordinary", () => prompt("你好，继续讨论")),
        undefined,
      );
      check(
        await time(host + "-anchor", () => prompt("at run (unique.ts:1:5)")),
        /syntheticMarker42/,
      );
    }
    const ambiguous = await prompt("same.ts");
    check(ambiguous, /a\/same.ts.*b\/same.ts/);
    assert.doesNotMatch(ambiguous ?? "", /Example/);
    for (const n of [1, 2]) {
      fs.writeFileSync(
        cwd + "/unique.ts",
        "export function target() { return " + n + "; }\n",
      );
      check(await prompt("unique.ts:1"), new RegExp("return " + n));
      if (native) assert.equal(await prompt("unique.ts:1"), undefined);
      agent.session.surface.nodes = [];
      check(await prompt("unique.ts:1"), new RegExp("return " + n));
    }
    for (const s of ["skip.ts", "secret.ts", "link.ts", "../outside.ts"])
      assert.equal(await prompt(s), undefined);
    f.enable(host, "observe", ["unique.ts"]);
    assert.equal(await prompt("unique.ts"), undefined);
    f.enable(host, "context", ["unique.ts"]);
    check(await prompt("function target"), /return 2/);
    fs.chmodSync(auth, 0o644);
    assert.equal(await prompt("unique.ts"), undefined);
    fs.chmodSync(auth, 0o600);
    f.enable(host, "logs");
    const args = { cwd, commands: [{ command }] };
    const value = await time(host + "-logs", async () => {
      if (native) {
        const t = tools.run_checks;
        return t.output.render(args, await t.execute(args, { agent }))[0].text;
      }
      const data =
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "run_checks", arguments: args },
        }) + "\n";
      return JSON.parse(
        invoke(
          dist + "mcp-server.mjs",
          ["--host", host === "dsh_mcp" ? "dsh" : host],
          data,
        ),
      ).result.content[0].text;
    });
    assert.match(
      value,
      /exit=7.*first failure.*x600.*Caused by A.*independent B.*last error/s,
    );
    const id = value.match(/recall \w+ (\S+)/)[1];
    const parts = [];
    let offset = 0;
    await time(host + "-recall", () => {
      do {
        const page = JSON.parse(
          invoke(bridge, ["recall", host, id, String(offset)]),
        );
        parts.push(Buffer.from(page.base64, "base64"));
        offset = page.next;
      } while (offset !== null);
    });
    const record = JSON.parse(Buffer.concat(parts));
    assert.equal(
      Buffer.concat(
        record.frames.map((x) => Buffer.from(x[2], "base64")),
      ).toString(),
      original,
    );
    return {
      project: project.name,
      version: project.version,
      host,
      scenarios: supported ? "P P P P P P" : "D D D D P D",
      raw: original.length,
      returned: value.length,
    };
  } finally {
    if (previous === undefined) delete process.env.AF_PILOT_DSH;
    else process.env.AF_PILOT_DSH = previous;
    f.clean();
  }
}
const rows = [];
for (const project of [
  ...list,
  ...extra.map((name) => ({ name, path: os.homedir() + "/projects/" + name })),
]) {
  const p = project.path;
  const version = read(p + "/.docs-harness/config.json").version;
  assert.ok(fs.existsSync(p + "/scripts/harness.py"));
  assert.ok(
    fs
      .readFileSync(p + "/AGENTS.md", "utf8")
      .toLowerCase()
      .includes("docs-harness"),
  );
  for (const host of ["antigravity", "codex", "dsh"]) {
    const row = await run(
      { ...project, version },
      host,
      project === list[0] && host !== "antigravity",
    );
    rows.push(row);
    console.log(Object.values(row).join(" "));
  }
}
console.log(await run({ name: "MCP fallback", version: "fixture" }, "dsh_mcp"));
console.log({
  registered: list.length,
  extra: extra.length,
  scope: "isolated fixtures",
  p95ms: Object.fromEntries(
    Object.entries(timings).map(([k, t]) => [
      k,
      [
        t.length,
        +t.sort((a, b) => a - b)[Math.ceil(t.length * 0.95) - 1].toFixed(2),
      ],
    ]),
  ),
});
