import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fixture, bridge } from "../../../integration/context/fixture.mjs";

test(
  "development identity remains independent of downstream and stats",
  { skip: process.platform !== "darwin" },
  (t) => {
    const f = fixture();
    t.after(f.clean);
    const { home, cwd, env } = f;
    const git = (...args) =>
      execFileSync("/usr/bin/git", args, { cwd, env, stdio: "pipe" });
    const tree = home + "/orca/workspaces/sample/dev";
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    git("worktree", "add", "--detach", tree);
    const key = (p) => {
      const s = fs.statSync(p);
      return s.dev + ":" + s.ino;
    };
    const dir = home + "/.local/share/agent-fast/daily";
    const policy = dir + "/policy.json";
    fs.mkdirSync(dir, { recursive: true, mode: 448 });
    const development = {
      path: cwd,
      id: key(cwd),
      git: key(cwd + "/.git"),
      context: true,
      logs: true,
    };
    const save = (development) =>
      fs.writeFileSync(
        policy,
        JSON.stringify({
          version: 1,
          roots: [],
          development,
          codex: { context: true, entry: { context: bridge } },
        }),
        { mode: 384 },
      );
    const hit = (root) =>
      !!JSON.parse(
        execFileSync(
          process.execPath,
          [bridge, "user-prompt-submit", "--host", "codex", "--daily"],
          {
            cwd: root,
            env,
            input: JSON.stringify({
              cwd: root,
              prompt: "unique.ts:1",
              hook_event_name: "UserPromptSubmit",
            }),
          },
        ),
      ).hookSpecificOutput;
    save(development);
    assert.ok(hit(cwd) && hit(tree));
    const fake = home + "/orca/workspaces/sample/fake";
    fs.mkdirSync(fake);
    fs.copyFileSync(tree + "/.git", fake + "/.git");
    fs.copyFileSync(tree + "/unique.ts", fake + "/unique.ts");
    assert.ok(!hit(fake));
    fs.chmodSync(policy, 420);
    assert.ok(!hit(tree));
    fs.chmodSync(policy, 384);
    fs.renameSync(cwd, cwd + ".saved");
    fs.cpSync(cwd + ".saved", cwd, { recursive: true });
    assert.ok(!hit(cwd));
    fs.rmSync(cwd, { recursive: true });
    fs.renameSync(cwd + ".saved", cwd);
    save({ ...development, git: "1:2" });
    assert.ok(!hit(cwd) && !hit(tree));
    save(undefined);
    assert.ok(!hit(tree) && !hit(cwd));
    assert.ok(!fs.existsSync(home + "/.local/share/agent-fast/stats-v1"));
  },
);
