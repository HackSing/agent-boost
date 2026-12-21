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
const isChallenge = text => text.includes("[Docs Harness 补查]") || text.includes("这是最小的治本方案吗？请只做 1 轮");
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
const PLAN_PATH_RE = /(^|[\\/])((?:docs[\\/]|\.docs-harness[\\/])?plans[\\/](?!archive[\\/]).+\.(md|json)|brain[\\/][^\\/]+[\\/][^\\/]*plan[^\\/]*\.md|implementation_plan\.md)$/i;
const EXCLUDED_PLAN_NAME_RE = /(^|[\\/])(readme|changelog|todo|index|codemap|license|contributing)\.md$/i;
const NON_CODE_DRAFT_RE = /(^|[\\/])\.docs-harness[\\/](inputs|tasks|reports)[\\/]/i;
const NON_PLAN_ARTIFACT_NAME_RE = /(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot)/i;
const NON_PLAN_ARTIFACT_SUMMARY_RE = /(模拟图|效果图|设计图|原型图|视觉.{0,4}预览|交互原型|生图|mockup|wireframe|visual\s+preview)/i;
const PATCH_FILE_RE = /^(?:\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+|\*\*\*\s+Move\s+to:\s+|\+\+\+\s+(?:b\/)?)(.+?)\s*$/gm;
const HARNESS_PLAN_CREATE_RE = /harness\.py\s+plan\s+(?:create|amend)\b/i;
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

function isPlanPath(filePath) {
  return Boolean(filePath && PLAN_PATH_RE.test(filePath) && !EXCLUDED_PLAN_NAME_RE.test(filePath));
}

function isNonCodeDocPath(filePath) {
  return Boolean(filePath && (NON_CODE_DRAFT_RE.test(filePath) || EXCLUDED_PLAN_NAME_RE.test(filePath)));
}

function isNonPlanFeedbackArtifact(filePath, meta) {
  const base = filePath ? filePath.split(/[\\/]/).pop() : "";
  const summary = typeof meta?.Summary === "string" ? meta.Summary : "";
  return Boolean((base && NON_PLAN_ARTIFACT_NAME_RE.test(base)) || (summary && NON_PLAN_ARTIFACT_SUMMARY_RE.test(summary)));
}

function classifyEditedPath(rawPath, summary, planPaths, meta = null) {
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
  if (isNonCodeDocPath(filePath)) return;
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

function recordShellCommand(cmd, summary) {
  if (HARNESS_PLAN_CREATE_RE.test(cmd) && !cmd.includes("--dry-run")) {
    summary.created_plan = true;
  }
  if (ORCA_DISPATCH_RE.test(cmd)) {
    summary.dispatched_worker = true;
  }
}

function recordEditTool(toolName, args, summary, planPaths) {
  if (toolName === "apply_edits" && Array.isArray(args.edits)) {
    for (const item of args.edits) classifyEditedPath(item?.path, summary, planPaths);
    return;
  }
  if (toolName === "apply_patch") {
    const paths = extractPatchPaths(String(args.patch ?? args.input ?? ""));
    if (!paths.length) {
      summary.edited_code = true;
      return;
    }
    for (const p of paths) classifyEditedPath(p, summary, planPaths);
    return;
  }
  const meta = parseToolArgs(args.ArtifactMetadata);
  classifyEditedPath(args.path ?? args.Path ?? args.file_path ?? args.filePath, summary, planPaths, Object.keys(meta).length ? meta : null);
}

function recordToolCall(toolName, rawArgs, summary, planPaths) {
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
      classifyEditedPath(p, summary, planPaths);
    }
    return;
  }
  if (EDIT_TOOLS.has(toolName)) {
    recordEditTool(toolName, args, summary, planPaths);
    return;
  }
  if (READ_TOOLS.has(toolName)) {
    summary.inspected_code = true;
    const p = String(args.path ?? args.Path ?? args.file_path ?? args.filePath ?? "");
    if (isPlanPath(p) && planPaths && !planPaths.read.includes(p)) planPaths.read.push(p);
  }
  if (SHELL_TOOLS.has(toolName)) {
    recordShellCommand(String(args.command ?? args.cmd ?? args.CommandLine ?? ""), summary);
    if (Array.isArray(args.commands)) {
      for (const entry of args.commands) recordShellCommand(String(entry?.command ?? ""), summary);
    }
  }
}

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
  const summary = {
    inspected_code: false,
    edited_code: false,
    created_plan: false,
    asked_user: false,
    already_challenged: false,
    dispatched_worker: false,
  };
  const planPaths = { written: [], read: [] };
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
      recordToolCall(String(ev.data?.name ?? ""), ev.data?.arguments, summary, planPaths);
    }
  }

  const header = agent?.session?.header ?? {};
  return {
    hook_event_name: "Stop",
    session_id: String(header.id ?? ""),
    cwd: String(header.cwd ?? process.cwd()),
    turn_id: turn !== undefined && turn !== null ? `t${turn}` : `u${lastUserIdx}`,
    stop_hook_active: summary.already_challenged,
    prompt: userText,
    last_assistant_message: lastAssistantMessage,
    turn_summary: summary,
    plan_paths: planPaths,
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
