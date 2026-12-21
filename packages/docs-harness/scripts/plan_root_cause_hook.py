#!/usr/bin/env python3
"""跨宿主确定性方案治本 Stop / PreToolUse 统一钩子。

只守确定性硬边界：本轮真实新建/修改了方案文件或确认型方案文档（且尚未改业务代码、
当前内容未通过治本复核），或 `worker_done` 携带未复核方案文件时拦截 1 轮。
不做自由文本猜词，也不扫描工作区无关旧方案；任意异常 fail-open 返回 `{}`。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import plan_delivery_gate as _gate  # noqa: E402

MAX_MANUAL_CHALLENGE_CHARS = 40
LOOP_GUARD_TTL_SECONDS = 600
LOOP_GUARD_MAX_ENTRIES = 64
DIAG_LOG_MAX_BYTES = 262_144
DIAG_LOG_ENV = "DOCS_HARNESS_HOOK_LOG"

_CHALLENGE_CHECKS = "[Docs Harness 补查]"
_LEGACY_MARKER = "这是最小的治本方案吗？请只做 1 轮"
PLAN_CHALLENGE_REASON = (
    _CHALLENGE_CHECKS + "请对当前方案做 1 轮系统性全链路治本核查："
    "① 查清根因与真源：找到真正出错的源头和状态归属；凡因底层、框架、三方库或旧注释“做不到”而绕行的，必须直接读一手源码核实。"
    "② 顺着调用链查全：区分实际执行到的调用和无关定义，排查同类入口、上下游路径及调用方，说明哪些一并修复、哪些排除及理由。"
    "③ 在根因层做最小修复：去掉只遮住症状的局部特判、假状态和临时兜底，并说明当前问题与同类场景如何验证。"
    "④ 如实收口并守边界：已核实无误直接维持方案收口，未验证项标“待测”并给最小实验；若原任务只要方案，不要改代码。"
)
_AGY_SUFFIX = "保留自包含结论，前文会折叠到 Worked for。"
CHALLENGE_REASON = PLAN_CHALLENGE_REASON
ANTIGRAVITY_CHALLENGE_REASON = PLAN_CHALLENGE_REASON + _AGY_SUFFIX


def _is_challenge(text: str) -> bool:
    return _CHALLENGE_CHECKS in text or _LEGACY_MARKER in text


READ_OR_SEARCH_TOOLS = frozenset({
    "read_file", "view_file", "grep_search", "find_by_name", "list_dir", "batch_search", "quick_outline", "read_slices",
    "Read", "Grep", "Glob", "LS", "View", "Bash", "shell", "shell_command", "exec_command",
    "read", "glob", "grep", "ls", "bash", "pwsh", "pwsh_persistent",
})
EDIT_TOOLS = frozenset({
    "edit_file", "write_file", "apply_edits", "Edit", "Write", "MultiEdit", "NotebookEdit",
    "apply_patch", "write", "edit", "str_replace_editor",
})
CMD_TOOLS = frozenset({"run_command", "run_checks", "Bash", "shell", "shell_command", "exec_command", "bash", "pwsh", "pwsh_persistent"})
QUESTION_TOOLS = frozenset({"ask_question", "AskUserQuestion", "ask_user_question", "user_questions"})
CODEX_SYSTEM_PROMPT_PREFIXES = ("# AGENTS.md instructions", "<environment_context>", "<INSTRUCTIONS>")
FAST_TOOL_NAMES = {"batch_search", "quick_outline", "read_slices", "apply_edits", "run_checks"}
FAST_ALIASES = {
    prefix + tool: tool
    for prefix in ("mcp_agy-fast_fast_", "mcp_agent-fast_fast_", "mcp__agent-fast__", "mcp__agent_fast__", "mcp__agy-fast__")
    for tool in FAST_TOOL_NAMES
}
EXEC_TOKEN_RE = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$-]+|\S"""
)

OPT_OUT_RE = re.compile(r"(不用反证|跳过反证|别反证|直接给结论|skip\s+challenge)", re.IGNORECASE)
MANUAL_CHALLENGE_RE = re.compile(
    r"^(?:请)?(?:再)?(?:检查|核查|确认)?(?:一下)?(?:这)?(?:是否|是)?(?:最小的?|系统性的?)治本(?:方案)?(?:吗|了吗)?[？?。！!]*$"
)
ORCA_BOT_DIR_RE = re.compile(r"(^|[\\/])\.orca[\\/]bots([\\/]|$)", re.IGNORECASE)
ORCA_HOST_PATH_RE = re.compile(r"(^|[\\/])orca[\\/](agy-sessions|claude-agent-view|chat-scratch)([\\/]|$)", re.IGNORECASE)
NON_PLAN_ARTIFACT_NAME_RE = re.compile(r"(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot)", re.IGNORECASE)
NON_PLAN_ARTIFACT_SUMMARY_RE = re.compile(r"(模拟图|效果图|设计图|原型图|视觉.{0,4}预览|交互原型|生图|mockup|wireframe|visual\s+preview)", re.IGNORECASE)
USER_REQUEST_BLOCK_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)


def _exec_calls(raw: str):
    tokens = [t for t in EXEC_TOKEN_RE.findall(raw) if not t.startswith(("//", "/*"))]
    for i, token in enumerate(tokens):
        if token != "tools" or (i and tokens[i - 1] == "."):
            continue
        if i + 2 < len(tokens) and tokens[i + 1] == ".":
            name, start = tokens[i + 2], i + 3
        elif tokens[i + 1:i + 2] == ["["] and tokens[i + 3:i + 4] == ["]"]:
            name, start = tokens[i + 2][1:-1], i + 4
        else:
            continue
        if name == "exec" or tokens[start:start + 1] != ["("]:
            continue
        yield name, _exec_literal_args(tokens, start + 1)


def _exec_literal_args(tokens: list[str], start: int) -> dict[str, Any]:
    if tokens[start:start + 1] != ["{"]:
        return {}
    parts = []
    depth = 0
    for j in range(start, len(tokens)):
        token = tokens[j]
        if token in ("}", "]") and parts[-1] == ",":
            parts.pop()
        if token.startswith(("'", "`")):
            token = '"' + token[1:-1].replace("\\" + token[0], token[0]).replace('"', '\\"').replace("\n", "\\n") + '"'
        elif token.isidentifier() and tokens[j + 1:j + 2] == [":"]:
            token = json.dumps(token)
        parts.append(token)
        depth += (token == "{") - (token == "}")
        if depth == 0:
            return _parse_args_dict("".join(parts))
    return {}


def _extract_user_text(raw: str) -> str:
    if not raw:
        return ""
    match = USER_REQUEST_BLOCK_RE.search(raw)
    return match.group(1).strip() if match else raw.strip()


def _unquote_arg(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    stripped = value.strip()
    if len(stripped) >= 2 and stripped[0] in ('"', "[", "{") and stripped[-1] in ('"', "]", "}"):
        try:
            return json.loads(stripped)
        except json.JSONDecodeError:
            return value
    return value


def _is_plan_path(path_str: str) -> bool:
    return _gate.is_plan_artifact_path(path_str)


def _collect_session_paths(payload: dict[str, Any], fallback_cwd: str = "") -> list[str]:
    candidates = [v.strip() for k in ("cwd", "workspacePath", "workspace_path", "projectDir", "project_dir")
                  for v in (payload.get(k),) if isinstance(v, str) and v.strip()]
    for key in ("workspacePaths", "workspace_paths"):
        vals = payload.get(key)
        if isinstance(vals, list):
            candidates.extend(item.strip() for item in vals if isinstance(item, str) and item.strip())
    return candidates or ([fallback_cwd] if fallback_cwd else [])


def _is_orca_bot_session(payload: dict[str, Any], fallback_cwd: str = "") -> bool:
    return any(ORCA_BOT_DIR_RE.search(p) for p in _collect_session_paths(payload, fallback_cwd))


def _is_orca_host(payload: dict[str, Any], transcript_path: str, fallback_cwd: str = "") -> bool:
    return bool(transcript_path and ORCA_HOST_PATH_RE.search(transcript_path)) or any(
        ORCA_HOST_PATH_RE.search(p) for p in _collect_session_paths(payload, fallback_cwd)
    )


def _is_non_plan_feedback_artifact(path_str: str, meta: dict[str, Any]) -> bool:
    basename = re.split(r"[\\/]", path_str)[-1] if path_str else ""
    summary = str(meta.get("Summary", "") or "")
    return bool((basename and NON_PLAN_ARTIFACT_NAME_RE.search(basename)) or (summary and NON_PLAN_ARTIFACT_SUMMARY_RE.search(summary)))


def _classify_edit_tool(name: str, args: dict[str, Any]) -> tuple[bool, bool, list[str]]:
    if name in ("write_file", "edit_file", "Write", "Edit", "MultiEdit", "NotebookEdit", "write", "edit", "str_replace_editor"):
        path_val = str(_unquote_arg(args.get("Path", args.get("path", args.get("file_path", "")))) or "")
        meta = _unquote_arg(args.get("ArtifactMetadata"))
        if _is_plan_path(path_val):
            return (True, False, [path_val])
        if isinstance(meta, dict) and meta.get("RequestFeedback"):
            return (False, False, []) if _is_non_plan_feedback_artifact(path_val, meta) else (True, False, [path_val] if path_val else [])
        return (False, False, []) if _gate.is_non_code_doc_path(path_val) else (False, True, [])
    if name == "apply_edits":
        edits = _unquote_arg(args.get("edits"))
        if not isinstance(edits, list):
            return (False, True, [])
        paths = [str(item.get("path", "")) if isinstance(item, dict) else "" for item in edits]
        plan_paths = [p for p in paths if _is_plan_path(p)]
        return (bool(plan_paths), any(not _is_plan_path(p) and not _gate.is_non_code_doc_path(p) for p in paths), plan_paths)
    if name == "apply_patch":
        paths = _gate.extract_patch_paths(str(_unquote_arg(args.get("patch", args.get("input", ""))) or ""))
        if not paths:
            return (False, True, [])
        plan_paths = [p for p in paths if _is_plan_path(p)]
        return (bool(plan_paths), any(not _is_plan_path(p) and not _gate.is_non_code_doc_path(p) for p in paths), plan_paths)
    return (False, True, [])


def _classify_cmd_tool(args: dict[str, Any], completed: tuple[str, ...] = ()) -> tuple[bool, list[str], list[str], bool]:
    cmds = [v for v in (_unquote_arg(args.get("CommandLine", args.get("command", args.get("cmd", "")))),) if isinstance(v, str) and v.strip()]
    commands = _unquote_arg(args.get("commands"))
    if isinstance(commands, list):
        cmds.extend(str(e.get("command", "")) for e in commands if isinstance(e, dict) and e.get("command"))
    is_write, is_dispatch, written, read_only = False, False, [], []
    for cmd in cmds:
        if cmd in completed:
            continue
        w, wpaths, rpaths = _gate.extract_shell_plan_writes(cmd)
        is_write, is_dispatch = is_write or w, is_dispatch or _gate.is_orca_dispatch_command(cmd)
        written.extend(p for p in wpaths if p not in written)
        read_only.extend(p for p in rpaths if p not in read_only and p not in written)
    return (is_write, written, read_only, is_dispatch)


def _read_jsonl(transcript_path: str) -> list[dict[str, Any]]:
    path = Path(transcript_path)
    if not transcript_path or not path.is_file():
        return []
    entries: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                entries.append(obj)
    return entries


def _extract_content_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "\n".join(
            item["text"].strip() for item in content
            if isinstance(item, dict) and item.get("type") in ("text", "output_text", "input_text")
            and isinstance(item.get("text"), str) and item["text"].strip()
        )
    return ""


def _append_unique(target: list[str], items: list[str]) -> None:
    for item in items:
        if item and item not in target:
            target.append(item)


def _record_tool_call(name: str, args: dict[str, Any], state: dict[str, Any]) -> None:
    name = FAST_ALIASES.get(name, name)
    if name in QUESTION_TOOLS:
        state["asked_user"] = True
        return
    if name == "harness_plan_create":
        state["created_plan"] = True
        return
    if name == "str_replace_editor" and str(args.get("command", "")).strip() == "view":
        state["inspected_code"] = True
        p = str(_unquote_arg(args.get("path", args.get("file_path", ""))) or "")
        if _is_plan_path(p):
            _append_unique(state.setdefault("read_plan_paths", []), [p])
        return
    if name == "exec":
        raw = str(args.get("input", "") or args.get("code", "") or "")
        for tool, params in _exec_calls(raw):
            _record_tool_call(tool, params, state)
        return
    if name in EDIT_TOOLS:
        is_plan, is_code, plan_paths = _classify_edit_tool(name, args)
        state["created_plan"] = state["created_plan"] or is_plan
        state["edited_code"] = state["edited_code"] or is_code
        _append_unique(state.setdefault("written_plan_paths", []), plan_paths)
        return
    if name in READ_OR_SEARCH_TOOLS:
        state["inspected_code"] = True
        p = str(_unquote_arg(args.get("Path", args.get("path", args.get("file_path", "")))) or "")
        if _is_plan_path(p):
            _append_unique(state.setdefault("read_plan_paths", []), [p])
    if name in CMD_TOOLS:
        is_write, wpaths, rpaths, is_dispatch = _classify_cmd_tool(args, state.get("_completed_commands", ()))
        if is_write:
            state["created_plan"] = True
        _append_unique(state.setdefault("written_plan_paths", []), wpaths)
        _append_unique(state.setdefault("read_plan_paths", []), rpaths)
        if is_dispatch:
            state["dispatched_worker"] = True


def _is_codex_system_user_text(text: str) -> bool:
    stripped = text.lstrip()
    return any(stripped.startswith(prefix) for prefix in CODEX_SYSTEM_PROMPT_PREFIXES)


def _is_human_turn_entry(entry: dict[str, Any]) -> tuple[bool, str]:
    etype = entry.get("type")
    if etype == "USER_INPUT":
        text = _extract_user_text(str(entry.get("content", "")))
        return (not _is_challenge(text), text)
    if etype == "response_item":
        pl = entry.get("payload")
        if isinstance(pl, dict) and pl.get("type") == "message" and pl.get("role") == "user":
            text = _extract_user_text(_extract_content_text(pl.get("content")))
            return (True, text) if text and not _is_challenge(text) and not _is_codex_system_user_text(text) else (False, "")
        return (False, "")
    if etype == "user/message":
        data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
        src = data.get("source") if isinstance(data.get("source"), dict) else {}
        text = _extract_user_text(_extract_content_text(data.get("content"))) if src.get("kind") == "user" else ""
        return (True, text) if text and not _is_challenge(text) else (False, "")
    msg = entry.get("message") if isinstance(entry.get("message"), dict) else entry
    if (msg.get("role") or etype) != "user":
        return (False, "")
    content = msg.get("content")
    if isinstance(content, list) and all(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
        return (False, "")
    text = _extract_user_text(_extract_content_text(content))
    return (False, "") if _is_challenge(text) else (bool(text), text)


def _entry_contains_challenge(entry: dict[str, Any]) -> bool:
    data = entry.get("data") if isinstance(entry.get("data"), dict) else None
    pl = entry.get("payload") if isinstance(entry.get("payload"), dict) else None
    candidates = (
        entry.get("content"), entry["message"].get("content") if isinstance(entry.get("message"), dict) else None,
        data.get("content") if data else None, pl.get("content") if pl else None,
    )
    return any(_is_challenge(_extract_content_text(c)) for c in candidates)


def _parse_args_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            loaded = json.loads(raw)
            return loaded if isinstance(loaded, dict) else {}
        except json.JSONDecodeError:
            return {"input": raw}
    return {}


def _completed_commands(entries: list[dict[str, Any]]) -> dict[str, list[str]]:
    """Normalize Codex subprocess results independently of the JS wrapper."""
    results: dict[str, list[str]] = {}
    for entry in entries:
        payload = entry.get("payload")
        if entry.get("type") != "event_msg" or not isinstance(payload, dict) or payload.get("type") != "item_completed":
            continue
        item = payload.get("item")
        if not isinstance(item, dict) or item.get("type") != "CommandExecution":
            continue
        argv = item.get("command")
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
            continue
        cmd = argv[-1] if len(argv) == 1 or argv[-2].lower() in ("-command", "-c", "-lc") else shlex.join(argv)
        calls = _gate.plan_invocations(cmd)
        if not calls:
            continue
        paths = results.setdefault(cmd, [])
        if item.get("status") == "completed" and item.get("exit_code") == 0:
            _append_unique(paths, _gate.completed_plan_paths(
                calls, str(item.get("cwd") or ""), str(item.get("aggregated_output") or "")))
    return results


def _extract_turn_summary(entries: list[dict[str, Any]]) -> tuple[str, dict[str, Any]]:
    last_user_idx, user_text = -1, ""
    for idx, entry in enumerate(entries):
        is_human, text = _is_human_turn_entry(entry)
        if is_human:
            last_user_idx, user_text = idx, text
    state: dict[str, Any] = {
        "created_plan": False, "edited_code": False, "inspected_code": False, "asked_user": False,
        "already_challenged": False, "dispatched_worker": False, "written_plan_paths": [],
        "read_plan_paths": [], "last_user_idx": last_user_idx, "final_reply": "",
    }
    turn = entries[last_user_idx + 1:] if last_user_idx >= 0 else entries
    results = _completed_commands(turn)
    state["_completed_commands"] = tuple(results)
    for paths in results.values():
        if paths:
            state["created_plan"] = True
            _append_unique(state["written_plan_paths"], paths)
    for entry in turn:
        etype = entry.get("type")
        if etype == "PLANNER_RESPONSE":
            state["final_reply"] = _extract_content_text(entry.get("content")) or state["final_reply"]
            for call in entry.get("tool_calls") or []:
                if isinstance(call, dict):
                    _record_tool_call(str(call.get("name", "")), call.get("args") or {}, state)
        elif etype == "response_item":
            pl = entry.get("payload") if isinstance(entry.get("payload"), dict) else {}
            ptype = pl.get("type")
            if ptype == "message" and pl.get("role") == "assistant":
                state["final_reply"] = _extract_content_text(pl.get("content")) or state["final_reply"]
            elif ptype in ("function_call", "custom_tool_call"):
                _record_tool_call(str(pl.get("name", "")), _parse_args_dict(pl.get("arguments") if ptype == "function_call" else pl.get("input")), state)
            elif _entry_contains_challenge(entry):
                state["already_challenged"] = True
        elif etype == "assistant/message":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            msg_obj = data.get("message") if isinstance(data.get("message"), dict) else data
            state["final_reply"] = _extract_content_text(msg_obj.get("content")) or state["final_reply"]
        elif etype == "tool/call":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            _record_tool_call(str(data.get("name", "")), _parse_args_dict(data.get("arguments")), state)
        else:
            msg = entry.get("message") if isinstance(entry.get("message"), dict) else entry
            if (msg.get("role") or etype) == "assistant":
                content = msg.get("content")
                state["final_reply"] = _extract_content_text(content) or state["final_reply"]
                for block in (content if isinstance(content, list) else ()):
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        _record_tool_call(str(block.get("name", "")), block.get("input") if isinstance(block.get("input"), dict) else {}, state)
            elif _entry_contains_challenge(entry):
                state["already_challenged"] = True
    state.pop("_completed_commands", None)
    return (user_text, state)


def _guard_cache_path() -> Path:
    return Path(tempfile.gettempdir()) / "docs-harness-stop-hook-guard.json"


def _loop_guard_seen(key: str, *, now: float | None = None, cache_path: Path | None = None) -> bool:
    ts, path, records = time.time() if now is None else now, cache_path or _guard_cache_path(), {}
    if path.is_file():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                records = {str(k): float(v) for k, v in loaded.items() if isinstance(v, (int, float)) and ts - float(v) < LOOP_GUARD_TTL_SECONDS}
        except (OSError, ValueError, TypeError):
            records = {}
    if key in records:
        return True
    records[key] = ts
    if len(records) > LOOP_GUARD_MAX_ENTRIES:
        records = dict(sorted(records.items(), key=lambda item: item[1], reverse=True)[:LOOP_GUARD_MAX_ENTRIES])
    try:
        path.write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass
    return False


def _detect_dialect(payload: dict[str, Any]) -> str:
    return "antigravity" if any(k in payload for k in ("hookEventName", "continuationActive", "terminationReason", "lastUserInput")) else "claude"


def _session_key(payload: dict[str, Any], transcript_path: str, fallback_cwd: str = "") -> str:
    return str(payload.get("conversationId") or payload.get("session_id") or transcript_path or payload.get("cwd") or fallback_cwd or "")


def _loop_guard_digest(payload: dict[str, Any], transcript_path: str, last_user_idx: int, user_text: str, final_reply: str) -> str:
    session = _session_key(payload, transcript_path)
    turn_sig = f"u{last_user_idx}:{user_text[:120]}" if last_user_idx >= 0 else str(payload.get("turn_id") or user_text[:120] or final_reply[:120])
    return hashlib.sha256(f"{session}|{turn_sig}".encode("utf-8", errors="replace")).hexdigest()[:24]


def _default_diag_log_path() -> Path | None:
    override = os.environ.get(DIAG_LOG_ENV, "").strip()
    if override.lower() in ("0", "off", "false", "none"):
        return None
    if override:
        return Path(override)
    return Path(os.environ.get("DOCS_HARNESS_HOST_HOME", "").strip() or str(Path.home())) / ".docs-harness" / "logs" / "stop-hook.jsonl"


def _session_hash(session_key: str) -> str:
    return hashlib.sha256(session_key.encode("utf-8", errors="replace")).hexdigest()[:12] if session_key else ""


def _write_diag_log(
    log_path: Path | None, *, dialect: str, termination_reason: str,
    session_key: str, decision: str, reason_code: str, started_perf: float, error_type: str = "",
) -> None:
    rec: dict[str, Any] = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "dialect": dialect,
        "termination_reason": termination_reason[:40], "session_hash": _session_hash(session_key),
        "decision": decision, "reason_code": reason_code, "duration_ms": round((time.perf_counter() - started_perf) * 1000.0, 2),
    }
    if error_type:
        rec["error_type"] = error_type[:40]
    _gate.write_diag_record(log_path, rec)


def _turn_sig(payload: dict[str, Any], last_user_idx: int, user_text: str) -> str:
    turn_id = str(payload.get("turn_id") or "").strip()
    raw = f"tid:{turn_id}" if turn_id else (f"u{last_user_idx}:{user_text[:120]}" if last_user_idx >= 0 else user_text[:120])
    return hashlib.sha256(raw.encode("utf-8", errors="replace")).hexdigest()[:24] if raw else ""


def _merge_inline_summary(state: dict[str, Any], payload: dict[str, Any]) -> None:
    inline = payload.get("turn_summary")
    if isinstance(inline, dict):
        for key in ("created_plan", "edited_code", "inspected_code", "asked_user", "already_challenged", "dispatched_worker"):
            if key in inline:
                state[key] = bool(state[key] or inline[key])
        for key in ("written_plan_paths", "read_plan_paths"):
            if isinstance(inline.get(key), list):
                _append_unique(state[key], [str(x) for x in inline[key] if isinstance(x, str)])
    plan_paths = payload.get("plan_paths")
    if isinstance(plan_paths, dict):
        for src, dst in (("written", "written_plan_paths"), ("read", "read_plan_paths")):
            if isinstance(plan_paths.get(src), list):
                _append_unique(state[dst], [str(x) for x in plan_paths[src] if isinstance(x, str)])


def _parse_turn_context(payload: dict[str, Any], fallback_cwd: str) -> tuple[str, str, str, list[str], str, dict[str, Any], str]:
    dialect = _detect_dialect(payload)
    transcript_path = str(payload.get("transcriptPath") or payload.get("transcript_path") or "")
    skey, session_paths = _session_key(payload, transcript_path, fallback_cwd), _collect_session_paths(payload, fallback_cwd)
    transcript_user, state = _extract_turn_summary(_read_jsonl(transcript_path))
    _merge_inline_summary(state, payload)
    user_text = _extract_user_text(str(payload.get("lastUserInput") or payload.get("prompt") or "")) or transcript_user
    return (dialect, transcript_path, skey, session_paths, user_text, state, _turn_sig(payload, state["last_user_idx"], user_text))


def _stop_plan_decision(
    state: dict[str, Any], written_paths: list[Path], ref_paths: list[Path], ref_hints: list[str],
    *, is_orca_bot: bool, attestation_path: Path | None,
) -> tuple[str, str, list[Path]]:
    if is_orca_bot:
        return _gate.evaluate_orca_bot_stop(
            state, written_paths, ref_paths, ref_hints,
            plan_challenge_reason=PLAN_CHALLENGE_REASON, attestation_path=attestation_path,
        )
    if state["edited_code"]:
        return ("", "no_trigger", [])
    if written_paths:
        ver = _gate.verify_plan_paths(written_paths, store_path=attestation_path)
        if ver["stale"] or ver["unverified"]:
            return (PLAN_CHALLENGE_REASON, "plan_artifact_stale" if ver["stale"] else "plan_artifact_gate", [Path(p) for p in ver["stale"] + ver["unverified"]])
        if ver["verified"]:
            return ("", "verified_plan_artifact", [])
    if state["created_plan"]:
        return (PLAN_CHALLENGE_REASON, "plan_artifact_gate", [])
    return ("", "no_trigger", [])


def _evaluate_stop_detailed(
    payload: dict[str, Any], *, guard_cache_path: Path | None = None,
    fallback_cwd: str = "", attestation_path: Path | None = None,
) -> tuple[dict[str, Any], str, str, str]:
    dialect = _detect_dialect(payload)
    if dialect == "antigravity" and payload.get("terminationReason") != "NO_TOOL_CALL":
        tpath = str(payload.get("transcriptPath") or payload.get("transcript_path") or "")
        return ({}, dialect, _session_key(payload, tpath, fallback_cwd), "termination_not_no_tool_call")
    dialect, transcript_path, skey, session_paths, user_text, state, tsig = _parse_turn_context(payload, fallback_cwd)
    shash, is_bot = _session_hash(skey), _is_orca_bot_session(payload, fallback_cwd)
    final_reply = state["final_reply"] or str(payload.get("last_assistant_message") or "").strip()
    written_paths, ref_paths, ref_hints = _gate.collect_turn_plan_artifacts(state, user_text, final_reply, session_paths)
    if dialect == "antigravity" and (payload.get("fullyIdle") is False or payload.get("continuationActive")):
        if payload.get("continuationActive"):
            _gate.complete_pending_stop_attestation(shash, tsig, written_paths, attestation_path=attestation_path)
        return ({}, dialect, skey, "not_idle_or_continuation")
    if dialect != "antigravity" and payload.get("stop_hook_active"):
        _gate.complete_pending_stop_attestation(shash, tsig, written_paths, attestation_path=attestation_path)
        return ({}, dialect, skey, "stop_hook_active")
    if user_text and OPT_OUT_RE.search(user_text):
        return ({}, dialect, skey, "user_opt_out")
    if user_text and len(user_text) <= MAX_MANUAL_CHALLENGE_CHARS and MANUAL_CHALLENGE_RE.search(user_text):
        return ({}, dialect, skey, "manual_challenge")
    if state["already_challenged"]:
        _gate.complete_pending_stop_attestation(shash, tsig, written_paths, attestation_path=attestation_path)
        return ({}, dialect, skey, "already_challenged")
    if state["asked_user"]:
        return ({}, dialect, skey, "asked_user")
    reason, code, pending = _stop_plan_decision(
        state, written_paths, ref_paths, ref_hints, is_orca_bot=is_bot, attestation_path=attestation_path,
    )
    if not reason:
        return ({}, dialect, skey, code)
    if _loop_guard_seen(_loop_guard_digest(payload, transcript_path, state["last_user_idx"], user_text, final_reply), cache_path=guard_cache_path):
        return ({}, dialect, skey, "duplicate_guard")
    if pending or written_paths:
        _gate.record_pending_challenge(shash, tsig, pending or written_paths, event="Stop", store_path=attestation_path)
    if dialect == "antigravity":
        return ({"decision": "continue", "reason": reason + ("" if _is_orca_host(payload, transcript_path, fallback_cwd) else _AGY_SUFFIX)}, dialect, skey, code)
    return ({"decision": "block", "reason": reason}, dialect, skey, code)


def _evaluate_pre_tool_detailed(
    payload: dict[str, Any], *, fallback_cwd: str = "", attestation_path: Path | None = None,
) -> tuple[dict[str, Any], str, str, str]:
    dialect = _detect_dialect(payload)
    tpath = str(payload.get("transcriptPath") or payload.get("transcript_path") or "")
    skey = _session_key(payload, tpath, fallback_cwd)
    if payload.get("review_only") is True:
        return ({}, dialect, skey, "review_only")
    _, cmd = _gate.extract_pre_tool_command(payload, dialect)
    if not _gate.is_worker_delivery_command(cmd):
        return ({}, dialect, skey, "not_delivery_command")
    dialect, _, skey, session_paths, user_text, state, tsig = _parse_turn_context(payload, fallback_cwd)
    result, code = _gate.evaluate_pre_tool_use(
        payload, dialect=dialect, session_key=skey, turn_sig=tsig, session_paths=session_paths, state=state,
        user_text=user_text, plan_challenge_reason=PLAN_CHALLENGE_REASON, opt_out_re=OPT_OUT_RE, attestation_path=attestation_path,
    )
    return (result, dialect, skey, code)


def evaluate_pre_tool_use(
    payload: dict[str, Any], *, fallback_cwd: str = "", attestation_path: Path | None = None, diag_log_path: Path | None = None,
) -> dict[str, Any]:
    started = time.perf_counter()
    result, dialect, skey, code = _evaluate_pre_tool_detailed(payload, fallback_cwd=fallback_cwd, attestation_path=attestation_path)
    if diag_log_path is not None:
        _gate.write_pre_tool_diag_log(diag_log_path, event="PreToolUse", dialect=dialect, session_key=skey, decision="deny" if result else "pass", reason_code=code, started_perf=started)
    return result


def evaluate_stop(
    payload: dict[str, Any], *, guard_cache_path: Path | None = None,
    fallback_cwd: str = "", diag_log_path: Path | None = None, attestation_path: Path | None = None,
) -> dict[str, Any]:
    started = time.perf_counter()
    result, dialect, skey, code = _evaluate_stop_detailed(payload, guard_cache_path=guard_cache_path, fallback_cwd=fallback_cwd, attestation_path=attestation_path)
    if diag_log_path is not None:
        _write_diag_log(diag_log_path, dialect=dialect, termination_reason=str(payload.get("terminationReason") or ""), session_key=skey, decision=str(result.get("decision") or "pass"), reason_code=code, started_perf=started)
    return result


def main() -> int:
    started, dialect, term, skey, code, is_pre, error_type, result = time.perf_counter(), "unknown", "", "", "invalid_payload", False, "", {}
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if isinstance(payload, dict):
            is_pre = payload.get("hook_event_name") == "PreToolUse" or payload.get("hookEventName") == "PreToolUse"
            if is_pre:
                result, dialect, skey, code = _evaluate_pre_tool_detailed(payload, fallback_cwd=os.getcwd())
            else:
                term = str(payload.get("terminationReason") or "")
                result, dialect, skey, code = _evaluate_stop_detailed(payload, fallback_cwd=os.getcwd())
    except Exception as exc:
        result, code, error_type = {}, "runtime_error", type(exc).__name__
    if is_pre:
        _gate.write_pre_tool_diag_log(_gate.default_pre_tool_log_path(), event="PreToolUse", dialect=dialect, session_key=skey, decision="deny" if result else "pass", reason_code=code, started_perf=started)
    else:
        _write_diag_log(_default_diag_log_path(), dialect=dialect, termination_reason=term, session_key=skey, decision=str(result.get("decision") or "pass"), reason_code=code, started_perf=started, error_type=error_type)
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
