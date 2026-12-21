import { count, origin, linkPage } from "../core/measure.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  digest,
  grant,
  sensitive,
  privateFile,
  pilotStats,
  type Grant,
} from "./pilot.js";

const limit = 12 * 1024 * 1024;
const lifetime = 10 * 60_000;
const page = 3072;

// Every byte is addressed in the UTF-8 JSON envelope. Chunks preserve pipe arrival order.
function read(g: Grant, id: string) {
  if (!/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(id)) throw Error("invalid");
  const raw = privateFile(path.join(g.directory, "af-" + id), limit);
  if (digest(raw) !== id.slice(37)) throw Error("invalid");
  const record = JSON.parse(raw.toString());
  if (record.revision !== g.revision || Date.now() >= record.expires)
    throw Error("expired");
  return raw;
}

export function recall(host: string, id: string, offset: number) {
  const g = grant(host, process.cwd());
  if (g?.mode !== "logs" || !Number.isSafeInteger(offset) || offset < 0)
    throw Error("denied");
  const raw = read(g, id);
  if (grant(host, process.cwd())?.revision !== g.revision)
    throw Error("denied");
  if (offset >= raw.length) throw Error("range");
  const part = raw.subarray(offset, offset + page);
  pilotStats.recoveredBytes += part.length;
  return {
    offset,
    total: raw.length,
    next: offset + part.length < raw.length ? offset + part.length : null,
    base64: part.toString("base64"),
  };
}

// Scoped to the stdio server instance. One bounded buffer per result,
// no disk, no cross-process handle, no timer keeping the server alive.
const cache = new Map<
  string,
  {
    parent: ReturnType<typeof origin>;
    seq: number;
    raw: Buffer;
    seen: Uint8Array;
    revision: string;
    expires: number;
  }
>();
function forget(id: string) {
  cache.get(id)?.raw.fill(0);
  cache.delete(id);
}
export function replayPage(
  host: string,
  root: string,
  id: unknown,
  offset: unknown,
) {
  if (
    typeof id !== "string" ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    return;
  const item = cache.get(id);
  if (!item || offset >= item.raw.length) return;
  const scope = grant(host, root);
  if (
    !scope?.daily ||
    scope.revision !== item.revision ||
    Date.now() >= item.expires
  ) {
    forget(id);
    return;
  }
  count("authorized");
  const part = item.raw.subarray(offset, offset + page);
  let fresh = 0;
  for (let i = offset; i < offset + part.length; i++) {
    const mask = 1 << i % 8;
    if (!(item.seen[i >> 3] & mask)) {
      fresh++;
      item.seen[i >> 3] |= mask;
    }
  }
  pilotStats.recoveredBytes += fresh;
  linkPage(item.parent, ++item.seq);
  count("pageUnique", fresh);
  count("pageBytes", part.length);
  const result = {
    offset,
    total: item.raw.length,
    next: offset + part.length < item.raw.length ? offset + part.length : null,
    base64: part.toString("base64"),
  };
  count("pageBody", Buffer.byteLength(JSON.stringify(result)));
  return result;
}

type Pipe = "stdout" | "stderr";
type Frame = [number, Pipe, Buffer];
export function capture(g: Grant) {
  let size = 0;
  const frames: Frame[] = [];
  return {
    push(index: number, pipe: Pipe, bytes: Buffer) {
      size += bytes.length;
      if (size <= 8 * 1024 * 1024 && frames.length < 16384)
        frames.push([index, pipe, bytes]);
      else size = Infinity;
    },
    render(status: string[], max: number) {
      if (Number.isFinite(size)) count("rawBytes", size);
      else count("incomplete");
      if (size < 4096 || !Number.isFinite(size)) return;
      pilotStats.inputBytes += size;
      // Do not reorder partial lines across channels. Only identical adjacent lines may fold.
      const runs: { label: string; line: string; count: number }[] = [];
      let pending = Buffer.alloc(0);
      let previous = "";
      let length = 0;
      for (const [i, pipe, chunk] of frames) {
        const label = "#" + (i + 1) + " " + pipe;
        if (pending.length && label !== previous) return;
        previous = label;
        const data = Buffer.concat([pending, chunk]);
        const end = data.lastIndexOf(10) + 1;
        pending = data.subarray(end);
        if (pending.length > max) return;
        const text = new TextDecoder("utf8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(data.subarray(0, end));
        if (/[\x00-\x09\x0b-\x1f]/.test(text)) return;
        for (const line of text.split("\n").slice(0, -1)) {
          if (
            sensitive.test(line) ||
            /^\s*(?:[<{["]|---|[\w.-]+:\s|true$|false$|null$|-?\d+$)/.test(line)
          )
            return;
          const last = runs.at(-1);
          if (last?.label === label && last.line === line) last.count++;
          else {
            if ((length += line.length + label.length + 2) > max) return;
            runs.push({ label, line, count: 1 });
          }
        }
      }
      if (pending.length || !runs.some((r) => r.count > 1)) return;
      const body = [
        ...status,
        ...runs.map(
          (r) => r.label + (r.count > 1 ? " x" + r.count : "") + " | " + r.line,
        ),
      ].join("\n");
      if (Buffer.byteLength(body) + 200 > Math.min(max, size)) return;
      if (
        Date.now() >= g.expires ||
        g.mode !== "logs" ||
        grant(g.host, g.root)?.revision !== g.revision
      )
        return;
      const raw = Buffer.from(
        JSON.stringify({
          revision: g.revision,
          expires: Math.min(g.expires, Date.now() + lifetime),
          status,
          frames: frames.map(([i, p, b]) => [i + 1, p, b.toString("base64")]),
        }),
      );
      if (raw.length > limit) return;
      if (g.daily) {
        const id = randomUUID();
        const text =
          body +
          (["dsh", "pi"].includes(g.host)
            ? "\nReplay (same session/process, 120s max): run_checks "
            : "\nReplay (same MCP, 120s max): run_checks ") +
          JSON.stringify({ commands: [], replay: id, offset: 0 }) +
          "; same cwd, follow next, decode base64 JSON frames.";
        if (
          cache.size >= 4 ||
          raw.length > 2 * 1024 * 1024 ||
          Buffer.byteLength(text) > Math.min(max, size)
        )
          return;
        pilotStats.outputBytes += Buffer.byteLength(text);
        count("frameTotal", raw.length);
        cache.set(id, {
          parent: origin(),
          seq: 0,
          raw,
          seen: new Uint8Array(Math.ceil(raw.length / 8)),
          revision: g.revision,
          expires: g.expires,
        });
        setTimeout(
          () => forget(id),
          Math.max(0, g.expires - Date.now()),
        ).unref();
        return text;
      }
      const id = randomUUID() + "." + digest(raw);
      const text =
        body +
        "\nReplay (10 min max): hook-bridge.mjs recall " +
        g.host +
        " " +
        id +
        " 0";
      if (Buffer.byteLength(text) > max) return;
      let held = 0;
      for (const name of fs.readdirSync(g.directory)) {
        if (!/^af-[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(name)) continue;
        const file = path.join(g.directory, name);
        const s = fs.lstatSync(file);
        if (Date.now() - s.mtimeMs > lifetime) {
          if (digest(privateFile(file, limit)) === name.slice(40))
            fs.unlinkSync(file);
        } else held += s.size;
      }
      if (held + raw.length > 4 * limit) return;
      const file = path.join(g.directory, "af-" + id);
      fs.writeFileSync(file, raw, { flag: "wx", mode: 0o600 });
      try {
        if (
          !read(g, id).equals(raw) ||
          grant(g.host, g.root)?.revision !== g.revision
        )
          throw Error("scope");
      } catch (e) {
        fs.unlinkSync(file);
        throw e;
      }
      pilotStats.outputBytes += Buffer.byteLength(text);
      return text;
    },
  };
}
