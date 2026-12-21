import { nativeEntry, nativeSession } from "./native.js";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createHash } from "node:crypto";

export type Grant = {
  host: string;
  root: string;
  files: string[];
  mode: "observe" | "context" | "logs";
  expires: number;
  directory: string;
  revision: string;
  daily?: boolean;
};

// Process-local counters only. No implicit sink, identifiers or filesystem telemetry.
export const pilotStats = {
  candidates: 0,
  offered: 0,
  duplicate: 0,
  timeouts: 0,
  failures: 0,
  inputBytes: 0,
  outputBytes: 0,
  recoveredBytes: 0,
  contextMs: 0,
  contextBytes: 0,
};
export const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

// Darwin realpath(3) checks the complete canonical path in one native call.
// Avoid repeated JS walks of every ancestor in the short hook.
export function canonical(p: string) {
  return process.platform === "darwin" ? fs.realpathSync.native(p) : fs.realpathSync(p);
}
export function privateFile(file: string, limit: number) {
  if (!path.isAbsolute(file) || canonical(file) !== file)
    throw Error("scope");
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const s = fs.fstatSync(fd);
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.uid !== process.getuid?.() ||
      s.mode & 0o077 ||
      s.size > limit
    )
      throw Error("access");
    const bytes = Buffer.alloc(s.size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== s.size)
      throw Error("changed");
    return bytes.subarray(0, s.size);
  } finally {
    fs.closeSync(fd);
  }
}

// A local installation may opt in specific entrypoints. The policy pins
// each main checkout and its Git directory. Linked roots need both pointers.
export function owned(p: string) {
  const s = fs.lstatSync(p);
  if (
    s.uid !== process.getuid?.() ||
    s.mode & 0o022 ||
    s.isSymbolicLink() ||
    canonical(p) !== p
  )
    throw Error("scope");
  return [s.dev, s.ino].join(":");
}
function pointer(p: string) {
  owned(p);
  const s = fs.lstatSync(p);
  if (!s.isFile() || s.size > 4096) throw Error("link");
  return fs.readFileSync(p, "utf8").trimEnd();
}
export function registered(cwd: string, main: string, home: string) {
  if (cwd === main) return true;
  const parent = path.join(home, "orca", "workspaces", path.basename(main));
  if (path.dirname(cwd) !== parent) return false;
  const file = path.join(cwd, ".git");
  const ref = pointer(file);
  if (!ref.startsWith("gitdir: ")) return false;
  const dir = ref.slice(8);
  if (path.dirname(dir) !== path.join(main, ".git", "worktrees")) return false;
  owned(dir);
  return (
    pointer(path.join(dir, "gitdir")) === file &&
    pointer(path.join(dir, "commondir")) === "../.."
  );
}
function daily(
  host: string,
  cwd: string,
  mode: "logs" | "context",
  anchor?: string,
): Grant | undefined {
  if (process.platform !== "darwin" || !["codex", "antigravity", "pi", "dsh"].includes(host))
    return;
  try {
    const home = os.homedir();
    const directory = path.join(home, ".local/share/agent-fast/daily");
    const file = path.join(directory, "policy.json");
    if (!fs.existsSync(file)) return;
    owned(directory);
    if (fs.statSync(directory).mode & 0o077) return;
    const bytes = privateFile(file, 32768);
    const cfg = JSON.parse(bytes.toString());
    if (
      cfg.version !== 1 ||
      cfg[host]?.[mode] !== true ||
      cfg[host].entry[mode] !== nativeEntry(host) ||
      (mode === "logs" && ["dsh","pi"].includes(host) && !nativeSession.getStore())
    )
      return;
    if (!path.isAbsolute(cwd) || cwd === "/" || !fs.statSync(cwd).isDirectory())
      return;
    const identity = owned(cwd);
    if (
      // Source development is a separate grant, never a registry or metrics slot.
      !(cfg.development ? [...cfg.roots, cfg.development] : cfg.roots).some(
        (r: {
          path: string;
          id: string;
          git: string;
          context: boolean;
          logs: boolean;
        }) =>
          r[mode] === true &&
          (cwd === r.path ||
            path.dirname(cwd) ===
              path.join(home, "orca/workspaces", path.basename(r.path))) &&
          owned(r.path) === r.id &&
          owned(path.join(r.path, ".git")) === r.git &&
          registered(cwd, r.path, home),
      )
    )
      return;
    if (host === "antigravity") {
      // The ACP plugin starts in PLUGIN_ROOT. Bind to the actual CLI parent,
      // never an arbitrary cwd from a model tool request or the desktop server.
      const pid = String(process.ppid);
      const opts = {
        encoding: "utf8" as const,
        timeout: 80,
        env: { PATH: "/usr/bin:/bin" },
        killSignal: "SIGKILL" as const,
      };
      const info = execFileSync(
        "/usr/sbin/lsof",
        ["-a", "-p", pid, "-d", "cwd,txt", "-Fn"],
        opts,
      ).split("\n");
      if (
        info[info.indexOf("fcwd") + 1] !== "n" + cwd ||
        info[info.indexOf("ftxt") + 1] !== "n" + cfg.agy
      )
        return;
    } else if (process.cwd() !== cwd) return;
    const st = fs.statSync(file, { bigint: true });
    return {
      host,
      root: cwd,
      mode,
      files: anchor ? [anchor] : [],
      directory,
      expires: Date.now() + 120000,
      revision: digest(
        [digest(bytes), st.ino, st.ctimeNs, host, cwd, identity, nativeSession.getStore() ?? ""].join("\0"),
      ),
      daily: true,
    };
  } catch {
    return;
  }
}

export function grant(
  host: string,
  cwd: string,
  feature: "context" | "logs" = "logs",
  anchor?: string,
): Grant | undefined {
  if (!/^(?:codex|pi|dsh|dsh_mcp|antigravity|cli|generic)$/.test(host)) return;
  const file = host === "pi" ? undefined : process.env["AF_PILOT_" + host.toUpperCase()];
  if (!cwd || process.platform === "win32") return;
  if (!file) return daily(host, cwd, feature, anchor);
  try {
    const directory = path.dirname(file);
    const dir = fs.statSync(directory);
    if (
      dir.uid !== process.getuid?.() ||
      dir.mode & 0o077 ||
      directory === cwd ||
      directory.startsWith(cwd + path.sep)
    )
      return;
    const bytes = privateFile(file, 16384);
    const g = JSON.parse(bytes.toString());
    const root = fs.statSync(cwd);
    if (
      !root.isDirectory() ||
      cwd !== fs.realpathSync(cwd) ||
      cwd === "/" ||
      g.identity !== [root.dev, root.ino].join(":") ||
      g.host !== host ||
      g.root !== cwd ||
      !Number.isSafeInteger(g.expires) ||
      g.expires <= Date.now() ||
      g.expires > Date.now() + 3600000 ||
      !["observe", "context", "logs"].includes(g.mode) ||
      !Array.isArray(g.files) ||
      g.files.length > 48 ||
      !g.files.every((f: unknown) => typeof f === "string")
    )
      return;
    // Replacing or rewriting even identical grant JSON starts a new replay scope.
    const stat = fs.statSync(file, { bigint: true });
    const scope = [file, stat.dev, stat.ino, stat.ctimeNs, stat.birthtimeNs];
    return {
      ...g,
      daily: false,
      directory,
      revision: digest(scope.join("\0") + "\0" + digest(bytes)),
    };
  } catch {
    return;
  }
}

export const sensitive =
  /secret|credential|password|passwd|api[_-]?key|token|private.key|authorization|bearer\s|sk-[a-z\d]{12}|AKIA[A-Z0-9]{16}|[\w+\/=-]{48}/i;
