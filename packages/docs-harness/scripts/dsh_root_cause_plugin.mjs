// docs-harness native DSH Cordis plugin (zero-dependency ESM, Node built-ins only).
// Hooks into `agent/turn-stopping` (deterministic plan artifact gate) and `tools/pre-execute`
// (in-memory worker_done filter) and delegates final decisions to `plan_root_cause_hook.py`.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

export const name = "docs-harness-stop-hook";
export const inject = [];

const PLUGIN_SOURCE = Object.freeze({ kind: "plugin", plugin: name });
const CHALLENGE_HEAD_RE = /^\s*(?:Stop hook blocked termination:\s*)?(?:\[Docs Harness 补查\]|这是最小的治本方案吗？请只做 1 轮)/;
const isChallenge = text => typeof text === "string" && CHALLENGE_HEAD_RE.test(text);
const DEFAULT_TIMEOUT_MS = 10_000;

const READ_TOOLS = new Set([
  "read", "read_file", "view_file", "glob", "grep", "grep_search",
  "find_by_name", "ls", "list_dir", "bash", "pwsh", "pwsh_persistent",
  "batch_search", "quick_outline", "read_slices",
]);
const FAST_ALIASES = new Map();
for (const prefix of [
  "mcp_agy-fast_fast_", "mcp_agent-fast_fast_",
  "mcp__agent-fast__", "mcp__agent_fast__", "mcp__agy-fast__",
]) {
  for (const tool of ["batch_search", "quick_outline", "read_slices", "apply_edits", "run_checks"]) {
    FAST_ALIASES.set(prefix + tool, tool);
  }
}
const EDIT_TOOLS = new Set([
  "write", "write_file", "edit", "edit_file", "apply_edits", "apply_patch",
]);
const QUESTION_TOOLS = new Set([
  "ask_user_question", "ask_question", "user_questions", "AskUserQuestion",
]);
const SHELL_TOOLS = new Set(["bash", "pwsh", "pwsh_persistent", "run_checks"]);
const PLAN_PATH_RE = /(^|[\\/])((?:docs[\\/]|\.docs-harness[\\/])?plans[\\/](?!archive[\\/]).+\.(md|json)|brain[\\/][^\\/]+[\\/](?:[^\\/]*[_.-])?plan(?:[_.-][^\\/]*)?\.md|implementation_plan\.md)$/i;
const EXCLUDED_PLAN_NAME_RE = /(^|[\\/])(readme|changelog|todo|index|codemap|license|contributing)\.md$/i;
const NON_CODE_DRAFT_RE = /(^|[\\/])\.docs-harness[\\/](inputs|tasks|reports)[\\/]/i;
const NON_PLAN_ARTIFACT_NAME_RE = /(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot|review[_-]?spec)/i;
const NON_CODE_DOC_EXT_RE = /\.(?:md|markdown|txt|html?|svg|png|jpe?g|webp|pdf)$/i;
const NON_CODE_ARTIFACT_DIR_RE = /(^|[\\/])(?:\.docs-harness[\\/](?:inputs|tasks|reports|views|runtime)[\\/]|\.gemini[\\/]antigravity[\\/]brain[\\/]|brain[\\/][^\\/]+[\\/](?:scratch|\.system_generated|\.user_uploaded)[\\/]|\.(?:claude|codex|dsh)[\\/]|docs[\\/](?:knowledge|acceptance|adr|runtime-verification|plans[\\/]archive)[\\/]|docs[\\/].*\.(?:md|txt|rst|adoc)$)/i;
const NON_PLAN_ARTIFACT_SUMMARY_RE = /(模拟图|效果图|设计图|原型图|视觉.{0,4}预览|交互原型|生图|mockup|wireframe|visual\s+preview)/i;
const PATCH_FILE_RE = /^(?:\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+|\*\*\*\s+Move\s+to:\s+|\+\+\+\s+(?:b\/)?)(.+?)\s*$/gm;
const HARNESS_PLAN_CREATE_RE = /harness\.py["']?\s+plan\s+(?:create|amend)\b/i;
const SHELL_SEG_TOK_RE = /@'[ \t]*\n(?:[\s\S]*?\n)?'@|@"[ \t]*\n(?:[\s\S]*?\n)?"@|(?:^|(?<=[\s;&|({]))#[^\n]*|&&|\|\||[;|\n{}]|"(?:\\.|`["`$]|[^"\\`])*"|'[^']*'|[ \t\r]+|[^\s;&|"'`{}]+|[\\`"']/gm;
const CONTROL_WORDS = new Set(["if", "then", "elif", "elseif", "else", "do", "while", "until", "try", "finally", "!", "time", "nohup", "command"]);
const PYTHON_BIN_RE = /^(?:python[\d.]*|py)(?:\.exe)?$/i;
const RECEIPT_STATUS_RE = /"?status"?\s*:\s*"?(frozen|amended|dry_run_valid|dry_run_invalid|error)"?/g;
const ORCA_DISPATCH_RE = /\borca(?:-(?:dev|ide|cli))?\s+(?:orchestration\s+(?:worker-start|send\b(?=.*--to\b))|worktree\s+create\b|bot\s+work\b)/i;
const WORKER_DONE_HINT_RE = /\bworker_done\b/i;

function extractTextBlocks(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block.type === "text" || block.type === "output_text")) {
      if (typeof block.text === "string" && block.text.trim()) parts.push(block.text.trim());
    }
  }
  return parts.join("\n");
}

function parseToolArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function normalizePath(filePath) {
  const raw = typeof filePath === "string" ? filePath.trim().replace(/^["'`]|["'`]$/g, "") : "";
  if (!raw) return "";
  let stripped = raw.toLowerCase().startsWith("file://") ? raw.slice(7) : raw;
  if (/^\/[A-Za-z]:[\\/]/.test(stripped)) stripped = stripped.slice(1);
  return stripped.split("#", 1)[0].split("?", 1)[0];
}

function isPlanPath(filePath) {
  const norm = normalizePath(filePath);
  return Boolean(norm && PLAN_PATH_RE.test(norm) && !EXCLUDED_PLAN_NAME_RE.test(norm) && !NON_CODE_DRAFT_RE.test(norm));
}

function isOutsideWorkspace(normPath, sessionCwd) {
  if (!sessionCwd || !normPath) return false;
  const slashNorm = normPath.replace(/\\/g, "/");
  const slashRoot = String(sessionCwd).trim().replace(/\\/g, "/");
  if (!slashRoot || slashNorm.startsWith("//") || slashRoot.startsWith("//")) return false;
  if (!path.isAbsolute(normPath) && !/^[A-Za-z]:[\\/]/.test(normPath)) return false;
  try {
    let candResolved = path.resolve(normPath);
    let rootResolved = path.resolve(sessionCwd);
    if (process.platform === "win32") {
      candResolved = candResolved.toLowerCase();
      rootResolved = rootResolved.toLowerCase();
    }
    const rel = path.relative(rootResolved, candResolved);
    return Boolean(rel && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)));
  } catch {
    return false;
  }
}

function isNonCodeDocPath(filePath, sessionCwd = "") {
  const norm = normalizePath(filePath);
  if (!norm || isPlanPath(norm)) return false;
  const base = norm.split(/[\\/]/).pop() || "";
  if (EXCLUDED_PLAN_NAME_RE.test(norm) || NON_CODE_ARTIFACT_DIR_RE.test(norm)) return true;
  if (NON_PLAN_ARTIFACT_NAME_RE.test(base) && NON_CODE_DOC_EXT_RE.test(base)) return true;
  return isOutsideWorkspace(norm, sessionCwd);
}

function isNonPlanFeedbackArtifact(filePath, meta) {
  const base = filePath ? filePath.split(/[\\/]/).pop() : "";
  const summary = typeof meta?.Summary === "string" ? meta.Summary : "";
  return Boolean((base && NON_PLAN_ARTIFACT_NAME_RE.test(base)) || (summary && NON_PLAN_ARTIFACT_SUMMARY_RE.test(summary)));
}

function classifyEditedPath(rawPath, summary, planPaths, meta = null, sessionCwd = "") {
  const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
  if (isPlanPath(filePath)) {
    summary.created_plan = true;
    if (planPaths && !planPaths.written.includes(filePath)) {
      planPaths.written.push(filePath);
    }
    return;
  }
  if (meta && typeof meta === "object" && meta.RequestFeedback) {
    if (!isNonPlanFeedbackArtifact(filePath, meta)) {
      summary.created_plan = true;
      if (filePath && planPaths && !planPaths.written.includes(filePath)) {
        planPaths.written.push(filePath);
      }
    }
    return;
  }
  if (isNonCodeDocPath(filePath, sessionCwd)) return;
  summary.edited_code = true;
}

function extractPatchPaths(patchText) {
  const paths = [];
  if (typeof patchText !== "string" || !patchText) return paths;
  for (const m of patchText.matchAll(PATCH_FILE_RE)) {
    const item = m[1].trim().replace(/^["']|["']$/g, "");
    if (item && item !== "/dev/null" && !paths.includes(item)) paths.push(item);
  }
  return paths;
}

function splitShellSegments(cmd) {
  const segs = [];
  let cur = [], buf = "";
  const flushTok = () => { if (buf) { cur.push(buf); buf = ""; } };
  const flushSeg = () => { flushTok(); if (cur.length) { segs.push(cur); cur = []; } };
  for (const m of String(cmd || "").replace(/\r\n/g, "\n").matchAll(SHELL_SEG_TOK_RE)) {
    const raw = m[0];
    if (raw.startsWith("#") && !buf) continue;
    if (raw === "&&" || raw === "||" || raw === ";" || raw === "|" || raw === "\n" || raw === "{" || raw === "}") { flushSeg(); continue; }
    if (/^[ \t\r]/.test(raw)) { flushTok(); continue; }
    buf += (raw.length >= 2 && ((raw[0] === "'" && raw.at(-1) === "'") || (raw[0] === '"' && raw.at(-1) === '"'))) ? raw.slice(1, -1) : raw;
  }
  flushSeg();
  return segs;
}

function addWrittenPlan(rawPath, summary, planPaths) {
  const p = typeof rawPath === "string" ? rawPath.trim().replace(/^["'`]|["'`]$/g, "") : "";
  if (isPlanPath(p)) {
    summary.created_plan = true;
    if (planPaths && !planPaths.written.includes(p)) planPaths.written.push(p);
  }
}

function recordShellSegment(rawTokens, summary, planPaths) {
  let t = rawTokens.slice();
  if (t[0]?.startsWith("(") && t.at(-1)?.endsWith(")")) {
    t[0] = t[0].slice(1); t[t.length - 1] = t.at(-1).slice(0, -1); t = t.filter(Boolean);
  }
  while (t.length > 1 && (CONTROL_WORDS.has(t[0].toLowerCase()) || (/^[A-Za-z_]\w*=/.test(t[0])) || t[0] === "&")) t.shift();
  if (t[0]?.startsWith("&") && t[0].length > 1) t[0] = t[0].slice(1);
  if (!t.length) return;
  const base0 = t[0].replace(/\\/g, "/").split("/").pop();
  let idx = 0;
  if (PYTHON_BIN_RE.test(base0)) {
    idx = 1;
    while (idx < t.length && t[idx].startsWith("-")) {
      if (t[idx] === "-c" || t[idx] === "-m") return;
      idx += (t[idx] === "-X" || t[idx] === "-W") ? 2 : 1;
    }
  }
  const scriptBase = (t[idx] || "").replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (scriptBase === "harness.py" && t[idx + 1] === "plan" && (t[idx + 2] === "create" || t[idx + 2] === "amend")) {
    const rest = t.slice(idx + 3);
    if (!rest.includes("--dry-run") && !rest.includes("--help") && !rest.includes("-h")) {
      summary.created_plan = true;
      const flag = t[idx + 2] === "create" ? "--output" : "--plan";
      const fIdx = rest.findIndex(x => x === flag || x.startsWith(flag + "="));
      if (fIdx >= 0) addWrittenPlan(rest[fIdx].includes("=") ? rest[fIdx].split("=", 2)[1] : rest[fIdx + 1], summary, planPaths);
    }
  }
}

function recordShellCommand(cmd, summary, planPaths = null, result = null) {
  if (!cmd || result?.isError) return;
  if (ORCA_DISPATCH_RE.test(cmd)) summary.dispatched_worker = true;
  if (!HARNESS_PLAN_CREATE_RE.test(cmd)) return;
  if (result !== null) {
    const out = String(result.output || "").trim();
    if (out) {
      const statuses = [...out.matchAll(RECEIPT_STATUS_RE)].map(m => m[1]);
      if (!statuses.includes("frozen") && !statuses.includes("amended")) return;
    }
  }
  for (const seg of splitShellSegments(cmd)) recordShellSegment(seg, summary, planPaths);
}

function recordEditTool(toolName, args, summary, planPaths, sessionCwd = "") {
  if (toolName === "apply_edits" && Array.isArray(args.edits)) {
    for (const item of args.edits) classifyEditedPath(item?.path, summary, planPaths, null, sessionCwd);
    return;
  }
  if (toolName === "apply_patch") {
    const paths = extractPatchPaths(String(args.patch ?? args.input ?? ""));
    if (!paths.length) {
      summary.edited_code = true;
      return;
    }
    for (const p of paths) classifyEditedPath(p, summary, planPaths, null, sessionCwd);
    return;
  }
  const meta = parseToolArgs(args.ArtifactMetadata);
  classifyEditedPath(args.path ?? args.Path ?? args.file_path ?? args.filePath, summary, planPaths, Object.keys(meta).length ? meta : null, sessionCwd);
}

function recordToolCall(toolName, rawArgs, summary, planPaths, toolResult = null, shellCommands = null, defaultCwd = "") {
  if (!toolName) return;
  toolName = FAST_ALIASES.get(toolName) ?? toolName;
  const args = parseToolArgs(rawArgs);
  if (QUESTION_TOOLS.has(toolName)) {
    summary.asked_user = true;
    return;
  }
  if (toolName === "harness_plan_create") {
    summary.created_plan = true;
    return;
  }
  if (toolName === "str_replace_editor") {
    const p = String(args.path ?? args.file_path ?? "");
    if (args.command === "view") {
      summary.inspected_code = true;
      if (isPlanPath(p) && planPaths && !planPaths.read.includes(p)) planPaths.read.push(p);
    } else {
      classifyEditedPath(p, summary, planPaths, null, defaultCwd);
    }
    return;
  }
  if (EDIT_TOOLS.has(toolName)) {
    recordEditTool(toolName, args, summary, planPaths, defaultCwd);
    return;
  }
  if (READ_TOOLS.has(toolName)) {
    summary.inspected_code = true;
    const p = String(args.path ?? args.Path ?? args.file_path ?? args.filePath ?? "");
    if (isPlanPath(p) && planPaths && !planPaths.read.includes(p)) planPaths.read.push(p);
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmds = [String(args.command ?? args.cmd ?? args.CommandLine ?? "")];
    if (Array.isArray(args.commands)) {
      for (const entry of args.commands) cmds.push(String(entry?.command ?? ""));
    }
    const cmdCwd = String(args.cwd ?? defaultCwd ?? "");
    for (const c of cmds) {
      if (!c.trim()) continue;
      recordShellCommand(c, summary, planPaths, toolResult);
      if (shellCommands) {
        shellCommands.push({
          command: c,
          cwd: cmdCwd,
          has_result: toolResult !== null,
          is_error: Boolean(toolResult?.isError),
          output: toolResult?.output ?? "",
        });
      }
    }
  }
}

export { isNonCodeDocPath, isPlanPath };

export function extractDshTurnPayload(agent, turn) {
  const events = Array.isArray(agent?.session?.events) ? agent.session.events : [];
  let lastUserIdx = -1;
  let userText = "";
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev?.type !== "user/message") continue;
    const data = ev.data ?? {};
    if (data.source?.kind !== "user") continue;
    const text = extractTextBlocks(data.content);
    if (text && !isChallenge(text)) {
      lastUserIdx = i;
      userText = text;
    }
  }

  const turnEvents = lastUserIdx >= 0 ? events.slice(lastUserIdx + 1) : events;
  const header = agent?.session?.header ?? {};
  const sessionCwd = String(header.cwd ?? process.cwd());
  const resultsByCallId = new Map();
  for (const ev of turnEvents) {
    if (ev?.type !== "tool/result") continue;
    const msg = ev.data?.message ?? ev.data ?? {};
    const cid = String(msg.toolCallId ?? msg.source?.callId ?? ev.data?.callId ?? "");
    if (cid) {
      resultsByCallId.set(cid, {
        isError: Boolean(msg.isError ?? ev.data?.isError),
        output: extractTextBlocks(msg.content ?? ev.data?.content),
      });
    }
  }

  const summary = {
    inspected_code: false,
    edited_code: false,
    created_plan: false,
    asked_user: false,
    already_challenged: false,
    dispatched_worker: false,
  };
  const planPaths = { written: [], read: [] };
  const shellCommands = [];
  let lastAssistantMessage = "";

  for (const ev of turnEvents) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "user/message") {
      const data = ev.data ?? {};
      const text = extractTextBlocks(data.content);
      if (data.source?.plugin === name || isChallenge(text)) {
        summary.already_challenged = true;
      }
      continue;
    }
    if (ev.type === "assistant/message") {
      const text = extractTextBlocks(ev.data?.message?.content ?? ev.data?.content);
      if (text) lastAssistantMessage = text;
      continue;
    }
    if (ev.type === "tool/call") {
      const cid = String(ev.data?.callId ?? ev.data?.id ?? "");
      const res = cid ? (resultsByCallId.get(cid) ?? null) : null;
      recordToolCall(String(ev.data?.name ?? ""), ev.data?.arguments, summary, planPaths, res, shellCommands, sessionCwd);
    }
  }

  return {
    hook_event_name: "Stop",
    session_id: String(header.id ?? ""),
    cwd: sessionCwd,
    turn_id: turn !== undefined && turn !== null ? `t${turn}` : `u${lastUserIdx}`,
    stop_hook_active: summary.already_challenged,
    prompt: userText,
    last_assistant_message: lastAssistantMessage,
    turn_summary: summary,
    plan_paths: planPaths,
    shell_commands: shellCommands,
  };
}

export function defaultHookScriptPath() {
  return path.join(os.homedir(), ".docs-harness", "hooks", "plan_root_cause_hook.py");
}

export function runPythonHook(hookScript, payload, timeoutMs = DEFAULT_TIMEOUT_MS, signal) {
  return new Promise((resolve) => {
    if (!hookScript || signal?.aborted) {
      resolve({});
      return;
    }
    const exe = process.platform === "win32" ? "python" : "python3";
    hookScript = path.resolve(hookScript);
    const args = process.platform === "win32" ? ["-X", "utf8", hookScript] : [hookScript];
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(val);
    };

    let child;
    try {
      child = spawn(exe, args, {
        // Session paths may be stale. Keep cwd in stdin for Orca bot detection.
        cwd: path.dirname(hookScript),
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve({});
      return;
    }

    let stdout = "";
    const killChild = () => {
      try { child.kill(); } catch {}
      done({});
    };
    const onAbort = () => killChild();
    const timer = setTimeout(killChild, timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => done({}));
    child.on("close", (code) => {
      if (code !== 0 || !stdout.trim()) return done({});
      try {
        const parsed = JSON.parse(stdout);
        done(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        done({});
      }
    });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      killChild();
    }
  });
}

function createPreExecuteListener(hookScript, timeoutMs) {
  return async (exec, next) => {
    try {
      const toolName = String(exec?.name ?? "");
      if (exec?.agent && SHELL_TOOLS.has(toolName)) {
        const args = parseToolArgs(exec.arguments);
        const cmd = String(args.command ?? args.cmd ?? args.CommandLine ?? "");
        if (WORKER_DONE_HINT_RE.test(cmd)) {
          const base = extractDshTurnPayload(exec.agent, exec.log?.turn);
          const payload = { ...base, hook_event_name: "PreToolUse", tool_name: toolName, tool_input: args };
          const res = await runPythonHook(hookScript, payload, timeoutMs, exec.signal);
          const out = res?.hookSpecificOutput;
          if (out?.permissionDecision === "deny" && typeof out.permissionDecisionReason === "string" && out.permissionDecisionReason.trim()) {
            return { kind: "deny", reason: out.permissionDecisionReason.trim() };
          }
        }
      }
    } catch {
      // Fail-open on PreToolUse hook failure.
    }
    return next();
  };
}

export function apply(ctx, rawConfig = {}) {
  if (typeof ctx?.on !== "function") return;
  const hookScript =
    typeof rawConfig?.hookScript === "string" && rawConfig.hookScript.trim()
      ? rawConfig.hookScript.trim()
      : defaultHookScriptPath();
  const timeoutMs =
    Number.isFinite(Number(rawConfig?.timeoutMs)) && Number(rawConfig.timeoutMs) > 0
      ? Number(rawConfig.timeoutMs)
      : DEFAULT_TIMEOUT_MS;

  const listener = async ({ agent, turn, signal } = {}) => {
    try {
      if (!agent || signal?.aborted) return;
      const payload = extractDshTurnPayload(agent, turn);
      const s = payload.turn_summary;
      if (s.asked_user) return;
      if (!payload.last_assistant_message && !s.already_challenged) return;
      const res = await runPythonHook(hookScript, payload, timeoutMs, signal);
      if (signal?.aborted || s.already_challenged) return;
      if (res?.decision === "block" && typeof res.reason === "string" && res.reason.trim()) {
        if (typeof agent.steer === "function") {
          agent.steer(Object.freeze({
            id: randomUUID(),
            role: "user",
            content: [{ type: "text", text: res.reason.trim() }],
            source: PLUGIN_SOURCE,
          }));
        }
      }
    } catch {
      // Fail-open: never block a DSH turn on hook failure.
    }
  };

  const preExecuteListener = createPreExecuteListener(hookScript, timeoutMs);
  if (typeof ctx.effect === "function") {
    ctx.effect(() => ctx.on("agent/turn-stopping", listener), `${name}: turn-stopping`);
    ctx.effect(() => ctx.on("tools/pre-execute", preExecuteListener), `${name}: pre-execute`);
  } else {
    ctx.on("agent/turn-stopping", listener);
    ctx.on("tools/pre-execute", preExecuteListener);
  }
}
