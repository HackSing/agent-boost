import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { DshTransport, HostId, ToolName } from "../types/adapter.js";

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextFileSafe(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) throw new Error("expected a regular file");
    return new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot read ${filePath}: ${error}`);
  }
}

export function requireObject(value: unknown, location: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const pathEnv = env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export async function readJsonFileSafe<T extends Record<string, unknown>>(
  filePath: string,
): Promise<T | null> {
  const raw = await readTextFileSafe(filePath);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error}`);
  }
  return requireObject(parsed, filePath) as T;
}

export async function writeJsonFileAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  await writeTextFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export async function writeTextFileAtomic(
  filePath: string,
  text: string,
  mode?: number,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const existing = await fs.lstat(filePath).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const handle = await fs.open(tmp, "wx", mode ?? (existing ? existing.mode & 0o777 : 0o600));
  try {
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, filePath);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

function markerDelimiters(style: "html" | "hash", tag: string): [string, string] {
  if (style === "hash") {
    return [`# ${tag}:start`, `# ${tag}:end`];
  }
  return [`<!-- ${tag}:start -->`, `<!-- ${tag}:end -->`];
}

function markerRange(text: string, start: string, end: string) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  // Catch truncated HTML delimiters even when neither exact token survives.
  const prefix = start.slice(0, start.lastIndexOf(":") + 1);
  const markerLines = text.split(/\r?\n/).filter(line => line.trimStart().startsWith(prefix));
  if (a < 0 && b < 0 && !markerLines.length) return null;
  const standalone = (index: number, marker: string) =>
    (index === 0 || text[index - 1] === "\n") &&
    /^(?:\r?\n|$)/.test(text.slice(index + marker.length));
  if (markerLines.length !== 2 || a < 0 || b <= a || a !== text.lastIndexOf(start) || b !== text.lastIndexOf(end)
    || !standalone(a, start) || !standalone(b, end)) {
    throw new Error(`Invalid or duplicate markers: expected one ordered pair ${start} / ${end}`);
  }
  return { start: a, end: b + end.length };
}

export function applyMarkedBlockUpsert(
  existing: string,
  blockBody: string,
  options: { style?: "html" | "hash"; tag?: string } = {},
): string {
  const style = options.style ?? "html";
  const tag = options.tag ?? "agent-fast";
  const [startMarker, endMarker] = markerDelimiters(style, tag);
  const block = `${startMarker}\n${blockBody.trim()}\n${endMarker}`;

  const range = markerRange(existing, startMarker, endMarker);
  if (range) return existing.slice(0, range.start) + block + existing.slice(range.end);
  const separator = !existing || existing.endsWith("\n") ? "" : "\n";
  return `${existing}${separator}${block}\n`;
}

export function applyMarkedBlockRemoval(
  existing: string,
  options: { style?: "html" | "hash"; tag?: string } = {},
): { text: string; changed: boolean } {
  const style = options.style ?? "html";
  const tag = options.tag ?? "agent-fast";
  const [startMarker, endMarker] = markerDelimiters(style, tag);

  const range = markerRange(existing, startMarker, endMarker);
  if (!range) return { text: existing, changed: false };
  const after = existing.slice(range.end).replace(/^\r?\n/, "");
  return { text: existing.slice(0, range.start) + after, changed: true };
}

export async function upsertMarkedBlock(
  filePath: string,
  blockBody: string,
  options: { style?: "html" | "hash"; tag?: string; dryRun?: boolean } = {},
): Promise<{ changed: boolean; created: boolean }> {
  const style = options.style ?? "html";
  const tag = options.tag ?? "agent-fast";

  const raw = await readTextFileSafe(filePath);
  const existing = raw ?? "";
  const existed = raw !== null;
  const next = applyMarkedBlockUpsert(existing, blockBody, { style, tag });

  const changed = next !== existing;
  if (changed && !options.dryRun) {
    await writeTextFileAtomic(filePath, next);
  }
  return { changed, created: !existed };
}

export async function removeMarkedBlock(
  filePath: string,
  options: { style?: "html" | "hash"; tag?: string; dryRun?: boolean } = {},
): Promise<{ changed: boolean }> {
  const style = options.style ?? "html";
  const tag = options.tag ?? "agent-fast";

  const existing = (await readTextFileSafe(filePath)) ?? "";
  const removed = applyMarkedBlockRemoval(existing, { style, tag });
  if (!removed.changed) {
    return { changed: false };
  }

  if (!options.dryRun) {
    await writeTextFileAtomic(filePath, removed.text);
  }
  return { changed: true };
}

export async function hasMarkedBlock(
  filePath: string,
  options: { style?: "html" | "hash"; tag?: string } = {},
): Promise<boolean> {
  const style = options.style ?? "html";
  const tag = options.tag ?? "agent-fast";
  const [startMarker, endMarker] = markerDelimiters(style, tag);
  const existing = (await readTextFileSafe(filePath)) ?? "";
  try {
    return Boolean(markerRange(existing, startMarker, endMarker));
  } catch (error) {
    throw new Error(`${filePath}: ${error}`);
  }
}

// A reading budget, independent of the host's maximum response size.
const WHOLE_FILE_LINES = 300;

export const investigationRoute = [
  "Simple local fault: check it directly. Complex faults only: reuse the snapshot, available index and prior reads.",
  "Batch symbol and reference searches from the failing entry through active wiring, guards and consumers.",
  "Separate reachable calls from candidate definitions. Check existing capabilities before adding a new layer or model call.",
  "Read only missing slices. If unavailable, use native search. Reopen evidence only when stale or incomplete.",
  "Follow one input across boundaries. Find the first broken invariant. Reject causes that cannot explain the symptom.",
  "Choose the cheapest observation that predicts different outcomes for competing causes. Stop when sufficient.",
].join(" ");

export function buildRoutingRulesMarkdown(
  host: HostId | "generic",
  tools: readonly ToolName[],
  cliPath?: string,
  dshTransport: DshTransport = "native",
): string {
  const toolSet = new Set(tools);

  if (host === "dsh") {
    const guidance: Record<ToolName, string> = {
      batch_search: "Combine file discovery and searches in one queries array. Use type=glob with pattern=src/**/*.ts, text, regex, symbol or read-only git. .asar/ virtual paths work (path=app.asar/out/foo.js).",
      quick_outline: "Inspect unfamiliar files via paths; use mode=skeleton for signatures (.asar/ supported).",
      read_slices: "Batch targeted reads via lineRanges (src/a.ts:1-60) or symbols (src/b.ts::Foo.run). .asar/ entries supported.",
      run_checks: "Group independent non-interactive tests or linters in commands with outputMode=compact. Keep dependent steps sequential.",
      apply_edits: "Group related multi-file edits with optional verification.",
    };
    const mcp = dshTransport === "mcp";
    const prefix = mcp ? "mcp__agent-fast__" : "";
    return [
      "## agent-fast in DSH",
      investigationRoute,
      mcp
        ? "For workspace tasks, prefer one matching MCP call over repeated pwsh, Get-ChildItem, Get-Content or shell searches. Pass the active workspace's absolute cwd on every call."
        : "Batch repeated shell reads. cwd defaults to the session workspace. Reuse the startup snapshot.",
      ...tools.map(tool => `- \`${prefix}${tool}\` ${guidance[tool]}`),
      "Keep simple single-file reads and edits native. Respect workspace permissions.",
    ].join("\n");
  }

  if (host === "antigravity") {
    return [
      "# agent-fast Tool Routing & Latency Hygiene Rules",
      investigationRoute,
      "",
      "Use available tools only. Fall back to native search, reads, edits and checks when a tool is unavailable.",
      "",
      "| Task | Preferred Tool |",
      "| :--- | :--- |",
      "| Known ranges or whole files up to " + WHOLE_FILE_LINES + " lines within the output budget | Built-in `read_file` (parallel for independent files) |",
      "| Unfamiliar file over " + WHOLE_FILE_LINES + " lines | " +
        (toolSet.has("quick_outline") ? "`quick_outline` (skeleton for signatures)" : "Native symbol search") +
        " before ranged reads |",
      ...(toolSet.has("read_slices") ? ["| Multiple short slices or symbol bodies | `read_slices` (`symbols` / `lineRanges`) |"] : []),
      ...(toolSet.has("batch_search") ? ["| Multiple queries | `batch_search` (start broad queries with `files_with_matches` or `count`) |"] : []),
      ...(toolSet.has("apply_edits") ? ["| Multiple hunks or files | `apply_edits` (omit bounds on unique targets, optional inline `verify`) |"] : []),
      ...(toolSet.has("run_checks") ? ["| Independent non-interactive commands | `run_checks` (compact output, serialize shared locks) |"] : []),
      "",
      "- Pass a concise `toolSummary` and explicit workspace `cwd` to agent-fast tools.",
      "- Reuse the `[agent-fast startup snapshot]` when present.",
      "- Wait for edits to succeed before launching dependent checks.",
    ].join("\n");
  }

  if (host === "pi") {
    const cmd = cliPath ?? "agent-fast";
    return [
      "---",
      "name: agent-fast",
      "description: Batch code search, multi-language symbol outlines, targeted slices, atomic multi-file edits, and concurrent compact checks via zero-overhead CLI.",
      "---",
      "",
      "# agent-fast CLI Skill",
      investigationRoute,
      "",
      "Keep normal single-file reads/edits on native tools. Batch multi-op exploration, symbol mapping, or concurrent checks via `bash`:",
      "",
      `- Search (text/regex/symbol/related/glob/git): \`${cmd} search --path src --symbol Foo --related src/foo.ts\``,
      `- Outlines / signatures skeleton: \`${cmd} outline src/a.ts src/b.ts --skeleton\``,
      `- Targeted slices / symbol bodies: \`${cmd} slice src/a.ts:1-80 src/b.ts::MyClass.run\``,
      `- Atomic multi-file edit + verify: \`${cmd} edit --best-effort --from-file edits.json\``,
      `- Concurrent compact checks: \`${cmd} check --compact --fail-fast "npm run typecheck" "npm test"\``,
      `- Fresh workspace snapshot: \`${cmd} snapshot\``,
    ].join("\n");
  }

  const lines: string[] = [
    "## agent-fast Tool Routing",
    investigationRoute,
    "",
    "Keep single-file native reads/edits on built-in tools. Use `agent-fast` MCP to batch multi-op exploration and noisy checks:",
  ];
  if (toolSet.has("quick_outline")) {
    lines.push(
      "- **Unfamiliar files over " + WHOLE_FILE_LINES + " lines**: call `quick_outline` (`mode: \"skeleton\"` for signatures) before reading full bodies.",
    );
  }
  if (toolSet.has("batch_search")) {
    lines.push(
      "- **Multi-query / symbol / related search**: pack `>=2` text, regex, `symbol`, `related`, `glob`, or read-only `git` queries into one `batch_search` call.",
    );
  }
  if (toolSet.has("read_slices")) {
    lines.push(
      "- **Targeted symbol bodies / small slices (`<=150` lines total)**: use `read_slices` with `symbols` (`path::Class.method`) or `lineRanges`.",
    );
  }
  if (toolSet.has("run_checks")) {
    lines.push(
      "- **Concurrent tests/linters/typechecks**: run `>=2` independent commands in one `run_checks` call (`outputMode: \"compact\"`, `failFast: true`).",
    );
  }
  if (toolSet.has("apply_edits")) {
    lines.push(
      "- **Multi-file atomic edits + verify**: use `apply_edits` with `bestEffort: true` (`>=3` files) and optional inline `verify`.",
    );
  }
  lines.push("- Reuse the `[agent-fast startup snapshot]` injected at session start instead of re-running `ls`/`git status`.");
  return lines.join("\n");
}
