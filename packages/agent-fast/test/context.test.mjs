import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  fixture,
  bridge,
  dist,
} from "../../../integration/context/fixture.mjs";

test(
  "pilot path predicates, revocation and source boundaries",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture();
    t.after(f.clean);
    const invoke = (prompt, cwd = f.cwd) => {
      const result = spawnSync(
        process.execPath,
        [bridge, "user-prompt-submit", "--host", "codex"],
        {
          cwd: f.cwd,
          env: f.env,
          input: JSON.stringify({
            hook_event_name: "UserPromptSubmit",
            prompt,
            cwd,
          }),
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 0);
      return JSON.parse(result.stdout).hookSpecificOutput?.additionalContext;
    };
    assert.equal(invoke("unique.ts:1"), undefined);
    const auth = f.enable("codex", "context");
    assert.match(invoke("unique.ts:1"), /syntheticMarker42/);
    assert.match(invoke("same.ts"), /candidates/);
    assert.match(invoke("a/same.ts"), /Example/);
    for (const p of [
      "unique.ts:99",
      "../unique.ts",
      "skip.ts",
      "link.ts",
      "secret.ts",
      "hello",
      "~~~\n" + "x\n".repeat(12) + "unique.ts",
    ])
      assert.equal(invoke(p), undefined);
    assert.equal(invoke("unique.ts", f.home), undefined);
    fs.writeFileSync(f.cwd + "/unique.ts", "const password = 123");
    assert.equal(invoke("unique.ts"), undefined);
    fs.writeFileSync(f.cwd + "/unique.ts", "class Probe {}");
    fs.unlinkSync(auth);
    assert.equal(invoke("unique.ts"), undefined);
  },
);

test(
  "CLI preserves the capture beyond old stream and spill limits and verifies replay",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture();
    t.after(f.clean);
    const auth = f.enable("cli", "logs");
    const cli = (command) =>
      spawnSync(
        process.execPath,
        [
          dist + "agent-fast.mjs",
          "check",
          "--json",
          JSON.stringify({ cwd: f.cwd, commands: [{ command }] }),
        ],
        { cwd: f.cwd, env: f.env, encoding: "utf8" },
      );
    const big = cli(
      "yes repeated | head -n 250000; printf 'tail exception\\n' >&2; exit 3",
    );
    assert.equal(big.status, 1);
    assert.match(
      big.stdout,
      /exit=3.*stdout x250000.*stderr .*tail exception/s,
    );
    const id = big.stdout.match(/recall cli (\S+)/)[1];
    const raw = fs.readFileSync(f.home + "/af-" + id);
    const frames = JSON.parse(raw).frames;
    assert.equal(
      Buffer.concat(frames.map((r) => Buffer.from(r[2], "base64"))).length,
      9 * 250000 + 15,
    );
    const page = (offset) =>
      spawnSync(
        process.execPath,
        [bridge, "recall", "cli", id, String(offset)],
        { cwd: f.cwd, env: f.env, encoding: "utf8" },
      );
    assert.deepEqual(
      Buffer.from(JSON.parse(page(3072).stdout).base64, "base64"),
      raw.subarray(3072, 6144),
    );
    for (const cmd of [
      "echo small",
      "yes '{\"err\":1}' | head -n 500; exit 1",
      "yes repeated | head -n 1100000; exit 1",
    ])
      assert.doesNotMatch(cli(cmd).stdout, /Replay/);
    fs.writeFileSync(f.home + "/af-" + id, "tampered");
    assert.equal(page(0).status, 1);
    fs.writeFileSync(f.home + "/af-" + id, raw);
    const original = fs.readFileSync(auth);
    const other = auth + ".other";
    fs.writeFileSync(other, original, { mode: 0o600 });
    f.env.AF_PILOT_CLI = other;
    assert.equal(page(0).status, 1);
    f.env.AF_PILOT_CLI = auth;
    assert.equal(page(0).status, 0);
    fs.unlinkSync(auth);
    assert.equal(page(0).status, 1);
    fs.writeFileSync(auth, original, { mode: 0o600 });
    assert.equal(page(0).status, 1);
  },
);

test(
  "replay falls back for cancellation, timeout, bad grants and mixed results",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture();
    t.after(f.clean);
    const file = f.enable("cli", "logs");
    const check = (commands, opts = {}) =>
      spawnSync(
        process.execPath,
        [
          dist + "agent-fast.mjs",
          "check",
          "--json",
          JSON.stringify({ cwd: f.cwd, commands, ...opts }),
        ],
        { cwd: f.cwd, env: f.env, encoding: "utf8", timeout: 6500 },
      );
    const failed = {
      command: "yes repeated | head -n 600; echo independent; exit 4",
    };
    const timeout = check([
      { command: "yes repeated | head -n 600; sleep 3", timeoutSec: 1 },
    ]);
    assert.match(timeout.stdout, /time[ d-]*out/i);
    assert.doesNotMatch(timeout.stdout, /Replay/);
    const cancel = check([failed, { command: "sleep 3" }], { failFast: true });
    assert.match(cancel.stdout, /cancelled|skipped/i);
    assert.doesNotMatch(cancel.stdout, /Replay/);
    const mixed = check([failed, { command: "echo ok" }]);
    assert.doesNotMatch(mixed.stdout, /Replay/);
    for (const patch of [
      { expires: 0 },
      { identity: "other" },
      { host: "dsh" },
    ]) {
      f.enable("cli", "logs");
      const config = JSON.parse(fs.readFileSync(file));
      fs.writeFileSync(file, JSON.stringify({ ...config, ...patch }));
      const out = check([failed]);
      assert.match(out.stdout, /independent/);
      assert.doesNotMatch(out.stdout, /Replay/);
    }
  },
);

test(
  "Antigravity accepts only first invocation in a single authorized root",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture();
    t.after(f.clean);
    const auth = f.enable("antigravity", "context");
    const invoke = (fields = {}) => {
      const event = {
        hookEventName: "PreInvocation",
        workspacePaths: [f.cwd],
        cwd: f.cwd,
        conversationId: "root",
        rootConversationId: "root",
        invocationNum: 0,
        lastUserInput: "unique.ts:1",
        ...fields,
      };
      const r = spawnSync(
        process.execPath,
        [bridge, "pre-invocation", "--host", "antigravity"],
        {
          cwd: f.home,
          env: f.env,
          input: JSON.stringify(event),
          encoding: "utf8",
        },
      );
      assert.equal(r.status, 0);
      return JSON.parse(r.stdout);
    };
    assert.match(invoke().injectSteps[0].userMessage, /syntheticMarker42/);
    for (const fields of [
      { invocationNum: 1 },
      { conversationId: "child" },
      { workspacePaths: [f.cwd, f.home] },
      { cwd: f.home, workspacePaths: [f.home] },
      { hookEventName: "PreToolUse" },
    ])
      assert.deepEqual(invoke(fields), {});
    const grant = JSON.parse(fs.readFileSync(auth));
    fs.writeFileSync(
      auth,
      JSON.stringify({ ...grant, expires: Date.now() - 1 }),
    );
    assert.deepEqual(invoke(), {});
  },
);

test("gated Codex bridge rejects expired, oversized and incomplete input", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture();
  t.after(f.clean);
  f.enable("codex", "context", ["unique.ts"]);
  const event = JSON.stringify({
    cwd: f.cwd,
    hook_event_name: "UserPromptSubmit",
    prompt: "unique.ts:1",
  });
  const invoke = (input, deadline) => {
    const r = spawnSync(
      process.execPath,
      [bridge, "user-prompt-submit", "--host", "codex", "--deadline-ms", deadline],
      { cwd: f.cwd, env: f.env, input, encoding: "utf8" },
    );
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(invoke(event, "1"), {});
  const future = () => String(process.hrtime.bigint() / 1000000n + 2000n);
  assert.deepEqual(invoke(event + " ".repeat(65536), future()), {});
  assert.deepEqual(invoke(event.slice(0, -1), future()), {});
});
