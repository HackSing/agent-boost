// One completion per local attempt. No arguments, handles or messages in the wire type.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { nativeEntry } from "./native.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonical, owned, registered, privateFile } from "./pilot.js";

const kinds = [
  "context",
  "snapshot",
  "run_checks",
  "page",
  "batch_search",
  "quick_outline",
  "apply_edits",
  "read_slices",
];
export const rpcPage = new AsyncLocalStorage<{
  request: unknown;
  id: unknown;
}>();
type Field =
  | "wireDelta"
  | "pageWire"
  | "priorDrops"
  | "candidate"
  | "authorized"
  | "tracked"
  | "filtered"
  | "duplicate"
  | "generated"
  | "timeout"
  | "error"
  | "rejected"
  | "cacheHit"
  | "cacheLookup"
  | "planned"
  | "executed"
  | "failed"
  | "passed"
  | "cancelled"
  | "skipped"
  | "rawBytes"
  | "defaultBytes"
  | "foldedBytes"
  | "frameTotal"
  | "pageSeq"
  | "pageBytes"
  | "pageUnique"
  | "pageBody"
  | "returned"
  | "outputBytes"
  | "exitNonzero"
  | "incomplete"
  | "unknown";
type Row = Partial<Record<Field, number>>;
const active = new AsyncLocalStorage<Row>();
export function count(k: Field, n = 1) {
  const r = active.getStore();
  if (r && Number.isSafeInteger(n) && (k === "wireDelta" || n >= 0))
    r[k] = (r[k] ?? 0) + n;
}
// Link only random measurement IDs within one grant generation. Neither
// replay capabilities nor their derivatives are written to the ledger.
const ids = new WeakMap<Row, { id: string; scope: string; parent?: string }>();
export function origin() {
  const row = active.getStore();
  return row && ids.get(row);
}
export function linkPage(parent: ReturnType<typeof origin>, seq: number) {
  const current = origin();
  if (current && parent && parent.scope === current.scope) {
    current.parent = parent.id;
    count("pageSeq", seq);
  }
}
const drops = new Map<string, number>();
// An isolated bundle can subscribe for verification without enabling any disk sink.
export const observe = new AsyncLocalStorage<
  (kind: string, values: Readonly<Row>) => void
>();

const WIN_HOSTS = ["codex", "antigravity", "claude", "dsh", "dsh_mcp", "pi"];
const WIN_FIELDS = new Set<Field>([
  "planned",
  "executed",
  "failed",
  "passed",
  "cancelled",
  "skipped",
  "cacheLookup",
  "cacheHit",
  "outputBytes",
  "error",
  "rejected",
  "timeout",
  "exitNonzero",
  "incomplete",
  "unknown",
  "returned",
  "rawBytes",
  "defaultBytes",
  "foldedBytes",
  "pageBytes",
  "pageUnique",
  "pageBody",
]);
const MAX_LEDGER_BYTES = 8388608;

function isUncWin(p: string) {
  return /^[/\\]{2}/.test(p);
}

function winBaseDir() {
  const local =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.resolve(local, "agent-fast");
}

function safeWinRegularFile(filePath: string, limit: number) {
  if (!filePath || isUncWin(filePath) || !path.isAbsolute(filePath)) return;
  const s = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!s || !s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > limit)
    return;
  if (fs.realpathSync.native(filePath).toLowerCase() !== path.resolve(filePath).toLowerCase())
    return;
  return s;
}

function permitWindows(host: string, kind: string) {
  if (!WIN_HOSTS.includes(host) || !kinds.includes(kind)) return;
  const baseDir = winBaseDir();
  if (isUncWin(baseDir)) return;
  const cfgPath = path.join(baseDir, "stats-config.json");
  const cfgStat = safeWinRegularFile(cfgPath, 16384);
  if (!cfgStat) return;
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  if (!cfg || cfg.version !== 1 || cfg.enabled !== true) return;
  if (Array.isArray(cfg.hosts) && !cfg.hosts.includes(host)) return;
  const statsDir = path.join(baseDir, "stats-v1");
  const dirStat = fs.lstatSync(statsDir, { throwIfNoEntry: false });
  if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) return;
  if (!dirStat) fs.mkdirSync(statsDir, { recursive: true });
  if (fs.realpathSync.native(statsDir).toLowerCase() !== path.resolve(statsDir).toLowerCase())
    return;
  const shard = new Date().toISOString().slice(0, 7) + ".jsonl";
  return {
    win: true as const,
    scope: "win:" + host,
    cfgPath,
    statsDir,
    file: path.join(statsDir, shard),
    stamp: fs.statSync(cfgPath, { bigint: true }).ctimeNs,
  };
}

function flushWindows(
  a: NonNullable<ReturnType<typeof permitWindows>>,
  host: string,
  kind: string,
  t: number,
  row: Row,
) {
  try {
    const curCfg = safeWinRegularFile(a.cfgPath, 16384);
    if (!curCfg || fs.statSync(a.cfgPath, { bigint: true }).ctimeNs !== a.stamp)
      throw Error();
    const existing = fs.lstatSync(a.file, { throwIfNoEntry: false });
    if (
      existing &&
      (!existing.isFile() ||
        existing.isSymbolicLink() ||
        existing.nlink !== 1 ||
        existing.size >= MAX_LEDGER_BYTES)
    )
      throw Error();
    const cleanRow: Record<string, number> = {};
    for (const [k, v] of Object.entries(row)) {
      if (WIN_FIELDS.has(k as Field) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
        cleanRow[k] = v;
      }
    }
    const lost = drops.get(a.scope) ?? 0;
    const line =
      JSON.stringify({
        v: 1,
        platform: "win32",
        priorDrops: lost,
        minute: Math.floor(Date.now() / 60000),
        host,
        kind,
        us: Math.round((performance.now() - t) * 1000),
        ...cleanRow,
      }) + "\n";
    const flags = fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(a.file, flags);
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.size >= MAX_LEDGER_BYTES) throw Error();
      if (fs.writeSync(fd, line) !== Buffer.byteLength(line)) throw Error();
      drops.delete(a.scope);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    if (drops.size < 64 || drops.has(a.scope))
      drops.set(a.scope, (drops.get(a.scope) ?? 0) + 1);
  }
}

const home = os.homedir(),
  base = path.join(home, ".local/share/agent-fast"),
  dir = base + "/stats-v1";
const safeDir = (p: string) => {
  owned(p);
  if (fs.statSync(p).mode & 0o077) throw Error();
};
function permit(host: string, cwd: string, kind: string) {
  if (
    !["codex", "antigravity", "dsh", "pi"].includes(host) ||
    !kinds.includes(kind) ||
    !fs.existsSync(dir)
  )
    return;
  safeDir(dir);
  const daily = base + "/daily";
  safeDir(daily);
  const stamp = fs.statSync(daily + "/policy.json", { bigint: true }).ctimeNs;
  const cfg = JSON.parse(privateFile(daily + "/policy.json", 32768).toString());
  const entry =
    kind === "snapshot" && host === "pi" ? process.argv[1] : nativeEntry(host);
  const extra =
    kind === "snapshot" &&
    ((host === "pi" && entry === cfg.codex?.entry?.context) ||
      (host === "antigravity" &&
        entry ===
          path.join(
            path.dirname(cfg.antigravity.entry.logs),
            "hook-bridge.mjs",
          )));
  if (
    !entry ||
    cfg.version !== 1 ||
    (!extra && !Object.values(cfg[host].entry).includes(entry))
  )
    return;
  if (cwd !== process.cwd() && host !== "antigravity") return;
  owned(cwd);
  const i = cfg.roots.findIndex(
    (r: any) =>
      (cwd === r.path ||
        path.dirname(cwd) ===
          path.join(home, "orca/workspaces", path.basename(r.path))) &&
      owned(r.path) === r.id &&
      owned(r.path + "/.git") === r.git &&
      registered(cwd, r.path, home),
  );
  if (i < 0) return;
  const r = cfg.roots[i],
    folder = dir + "/" + host + "-" + i;
  if (!fs.existsSync(folder)) return;
  safeDir(folder);
  const flag = folder + "/on";
  if (!fs.existsSync(flag)) return;
  const registry = home + "/.agent-fast-downstreams/projects.json";
  const revision = fs.statSync(registry, { bigint: true }).ctimeNs;
  if (
    !JSON.parse(privateFile(registry, 4194304).toString()).projects.some(
      (p: any) => p.path === r.path,
    )
  )
    return;
  const generation = fs.statSync(flag, { bigint: true }).ctimeNs;
  const consent = privateFile(flag, 512).toString();
  if (consent !== r.id + " " + r.git) return;
  return {
    file: folder + "/events",
    flag,
    generation,
    linked: Number(cwd !== r.path),
    identity: owned(folder + "/events"),
    folder,
    registry,
    revision,
    policy: daily + "/policy.json",
    stamp,
  };
}
function start(host: string, cwd: string, kind: string) {
  const row: Row = {},
    t = performance.now();
  try {
    const sink = observe.getStore();
    if (sink)
      return {
        row,
        end() {
          try {
            sink(kind, { ...row });
          } catch {}
        },
      };
    const left = () =>
      host === "codex" &&
      kind === "context" &&
      process.argv[5] === "--deadline-ms"
        ? Number(process.argv[6]) - Number(process.hrtime.bigint() / 1000000n)
        : Infinity;
    if (process.platform === "win32") {
      const w = permitWindows(host, kind);
      if (!w) return;
      return {
        row,
        end() {
          flushWindows(w, host, kind, t, row);
        },
      };
    }
    if (left() < 60) return;
    const a = permit(host, cwd, kind);
    if (!a) return;
    const scope = a.identity + ":" + a.generation;
    const id = randomUUID();
    if (kind === "run_checks" || kind === "page") ids.set(row, { id, scope });

    return {
      row,
      end() {
        try {
          if (
            host === "antigravity" &&
            !row.authorized &&
            cwd !== process.cwd()
          )
            return;
          // Setup has already been paid. Only the remaining gate budget
          // determines whether a completed attempt can still be recorded.
          if (left() < 30) throw Error();
          if (
            fs.statSync(a.registry, { bigint: true }).ctimeNs !== a.revision ||
            fs.statSync(a.policy, { bigint: true }).ctimeNs !== a.stamp
          )
            throw Error();
          const f = fs.constants,
            fd = fs.openSync(
              a.file,
              f.O_APPEND | f.O_WRONLY | f.O_NOFOLLOW | f.O_NONBLOCK,
            );
          try {
            const s = fs.fstatSync(fd);
            if (
              !s.isFile() ||
              s.nlink !== 1 ||
              s.mode & 0o077 ||
              s.size >= 8388608 ||
              s.dev + ":" + s.ino !== a.identity ||
              canonical(a.folder) !== a.folder ||
              fs.statSync(a.flag, { bigint: true }).ctimeNs !== a.generation
            )
              throw Error();
            const lost = drops.get(scope) ?? 0;
            const line =
              JSON.stringify({
                v: 1,
                priorDrops: lost,
                id,
                parent: ids.get(row)?.parent,
                minute: Math.floor(Date.now() / 60000),
                host,
                kind,
                linked: a.linked,
                us: Math.round((performance.now() - t) * 1000),
                ...row,
              }) + "\n";
            if (fs.writeSync(fd, line) !== line.length) throw Error();
            drops.delete(scope);
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          if (drops.size < 64 || drops.has(scope))
            drops.set(scope, (drops.get(scope) ?? 0) + 1);
        }
      },
    };
  } catch {
    /* Invalid/unavailable authority: never attribute an event. */
  }
}
export function contextAttempt<T>(host: string, cwd: string, fn: () => T): T {
  const s = start(host, cwd, "context");
  if (!s) return fn();
  try {
    return active.run(s.row, fn);
  } finally {
    if (
      !s.row.generated &&
      !s.row.error &&
      !s.row.timeout &&
      !s.row.duplicate &&
      !s.row.filtered
    )
      s.row.unknown = 1;
    s.end();
  }
}
export async function attempt<T>(
  host: string,
  cwd: string,
  kind: string,
  args: any,
  fn: () => Promise<T>,
): Promise<T> {
  const page =
    kind === "run_checks" &&
    args &&
    typeof args === "object" &&
    ("replay" in args || "offset" in args);
  const s = start(host, cwd, page ? "page" : kind);
  if (!s) return fn();
  return active.run(s.row, async () => {
    try {
      if (!page && kind !== "run_checks")
        for (const k of [
          "queries",
          "edits",
          "paths",
          "symbols",
          "lineRanges",
          "slices",
          "outlines",
        ])
          if (Array.isArray(args?.[k])) count("planned", args[k].length);
      const result: any = await fn();
      if (result?.isError || result?.ok === false) count("error");
      if (typeof result?.text === "string")
        count("outputBytes", Buffer.byteLength(result.text));
      const rpc = rpcPage.getStore();
      if (page && rpc && typeof result?.text === "string") {
        try {
          count(
            "pageWire",
            Buffer.byteLength(JSON.stringify(rpc.request)) +
              Buffer.byteLength(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: result.text }],
                    isError: Boolean(result.isError),
                  },
                }),
              ),
          );
        } catch {}
      }
      count("returned");
      return result;
    } catch (e) {
      count("error");
      throw e;
    } finally {
      s.end();
    }
  });
}
