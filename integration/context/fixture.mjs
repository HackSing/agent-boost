import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

export const dist = fileURLToPath(
  new URL("../../packages/agent-fast/dist/", import.meta.url),
);
export const bridge = dist + "hook-bridge.mjs";
export function fixture() {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "context-")),
  );
  const cwd = home + "/sample";
  fs.mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: home + "/codex",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => execFileSync("/usr/bin/git", args, { env, cwd });
  git("init", "-q");
  const shape = process.env.CONTEXT_SHAPE ?? "unique.ts";
  if (
    !/^(?:dir\/){0,12}unique\.(?:[cm]?[jt]sx?|py|go|rs|java|cpp|c|h)$/.test(
      shape,
    )
  )
    throw Error("shape");
  fs.mkdirSync(path.dirname(cwd + "/" + shape), { recursive: true });
  for (const dir of ["a", "b"]) {
    fs.mkdirSync(cwd + "/" + dir);
    fs.writeFileSync(cwd + "/" + dir + "/same.ts", "class Example {}");
  }
  fs.writeFileSync(
    cwd + "/" + shape,
    'export function target() { return "syntheticMarker42"; }\n',
  );
  fs.writeFileSync(cwd + "/secret.ts", 'password="privateDummy"\n');
  fs.writeFileSync(cwd + "/skip.ts", "ignored");
  fs.symlinkSync(home + "/outside.ts", cwd + "/link.ts");
  fs.writeFileSync(home + "/outside.ts", "outside");
  git("add", ".");
  fs.writeFileSync(cwd + "/.gitignore", "skip.ts\n");
  const { dev, ino } = fs.statSync(cwd);
  function enable(
    host,
    mode,
    files = [
      shape,
      "a/same.ts",
      "b/same.ts",
      "secret.ts",
      "skip.ts",
      "link.ts",
    ],
  ) {
    const file = home + "/" + host + ".json";
    fs.writeFileSync(
      file,
      JSON.stringify({
        root: cwd,
        host,
        identity: dev + ":" + ino,
        expires: Date.now() + 360000,
        mode,
        files,
      }),
      { mode: 0o600 },
    );
    env["AF_PILOT_" + host.toUpperCase()] = file;
    return file;
  }
  return {
    home,
    shape,
    cwd,
    env,
    enable,
    clean: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}
