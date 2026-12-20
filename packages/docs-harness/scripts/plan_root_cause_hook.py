#!/usr/bin/env python3
"""跨宿主防治标 Stop Hook：仅对可定位的证据冲突定向补查。

支持两类协议（自动识别 stdin 字段）：
1. Antigravity：`continuationActive` + `terminationReason=NO_TOOL_CALL` -> `{"decision": "continue", "reason": ...}`
2. Claude Code / Codex / Qoder / ZCode / DeepSeek Harness 桥接：`stop_hook_active` -> `{"decision": "block", "reason": ...}`

任意异常 fail-open 返回 `{}`，避免阻塞正常对话。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

MAX_MANUAL_CHALLENGE_CHARS = 40
LOOP_GUARD_TTL_SECONDS = 600
LOOP_GUARD_MAX_ENTRIES = 64

_CHALLENGE_CHECKS = "[Docs Harness 补查]"
_LEGACY_MARKER = "这是最小的治本方案吗？请只做 1 轮"
CHALLENGE_REASON = _CHALLENGE_CHECKS + "尚未验证却已定论。仅补能区分解释的链路证据，无法核实则改为假设并给最小实验。"
_AGY_SUFFIX = "保留自包含结论，前文会折叠到 Worked for。"
ANTIGRAVITY_CHALLENGE_REASON = CHALLENGE_REASON + _AGY_SUFFIX


def _is_challenge(text: str) -> bool:
    return _CHALLENGE_CHECKS in text or _LEGACY_MARKER in text


READ_OR_SEARCH_TOOLS = frozenset({
    "read_file", "view_file", "grep_search", "find_by_name", "list_dir",
    "batch_search", "quick_outline", "read_slices",
    "Read", "Grep", "Glob", "LS", "View", "Bash", "shell", "shell_command", "exec_command",
    "read", "glob", "grep", "ls", "bash", "pwsh", "pwsh_persistent",
})

EDIT_TOOLS = frozenset({
    "edit_file", "write_file", "apply_edits",
    "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch",
    "write", "edit", "str_replace_editor",
})

CMD_TOOLS = frozenset({
    "run_command", "run_checks",
    "Bash", "shell", "shell_command", "exec_command",
    "bash", "pwsh", "pwsh_persistent",
})

QUESTION_TOOLS = frozenset({"ask_question", "AskUserQuestion", "ask_user_question", "user_questions"})
CODEX_SYSTEM_PROMPT_PREFIXES = ("# AGENTS.md instructions", "<environment_context>", "<INSTRUCTIONS>")
FAST_TOOL_NAMES = {"batch_search", "quick_outline", "read_slices", "apply_edits", "run_checks"}
FAST_ALIASES = {
    prefix + tool: tool
    for prefix in (
        "mcp_agy-fast_fast_", "mcp_agent-fast_fast_",
        "mcp__agent-fast__", "mcp__agent_fast__", "mcp__agy-fast__",
    )
    for tool in FAST_TOOL_NAMES
}
# Tokenize literal tools.foo({...}) calls without executing transcript JavaScript.
EXEC_TOKEN_RE = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`"""
    r"""|[\w$-]+|\S"""
)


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


OPT_OUT_RE = re.compile(
    r"(不用反证|跳过反证|别反证|直接给结论|skip\s+challenge)",
    re.IGNORECASE,
)
MANUAL_CHALLENGE_RE = re.compile(
    r"^(?:请)?(?:再)?(?:检查|核查|确认)?(?:一下)?(?:这)?(?:是否|是)?"
    r"(?:最小的?|系统性)治本(?:方案)?(?:吗|了吗)?[？?。！!]*$"
)
ORCA_BOT_DIR_RE = re.compile(
    r"(^|[\\/])\.orca[\\/]bots([\\/]|$)",
    re.IGNORECASE,
)
ORCA_HOST_PATH_RE = re.compile(
    r"(^|[\\/])orca[\\/](agy-sessions|claude-agent-view|chat-scratch)([\\/]|$)",
    re.IGNORECASE,
)
PLAN_PATH_RE = re.compile(
    r"(^|[\\/])("
    r"docs[\\/]plans[\\/].+\.(md|json)|"
    r"brain[\\/][^\\/]+[\\/][^\\/]*plan[^\\/]*\.md|"
    r"implementation_plan\.md"
    r")$",
    re.IGNORECASE,
)
NON_CODE_DRAFT_PATH_RE = re.compile(
    r"(^|[\\/])\.docs-harness[\\/](inputs|tasks|reports)[\\/]",
    re.IGNORECASE,
)
NON_PLAN_ARTIFACT_NAME_RE = re.compile(
    r"(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot)",
    re.IGNORECASE,
)
NON_PLAN_ARTIFACT_SUMMARY_RE = re.compile(
    r"(模拟图|效果图|设计图|原型图|视觉.{0,4}预览|交互原型|生图|mockup|wireframe|visual\s+preview)",
    re.IGNORECASE,
)
HARNESS_PLAN_CREATE_RE = re.compile(r"harness\.py\s+plan\s+create\b", re.IGNORECASE)
USER_REQUEST_BLOCK_RE = re.compile(
    r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>",
    re.DOTALL,
)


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
    return bool(path_str and PLAN_PATH_RE.search(path_str))


def _is_non_code_draft_path(path_str: str) -> bool:
    return bool(path_str and NON_CODE_DRAFT_PATH_RE.search(path_str))


# Match a relation within adjacent clauses, never a topic, response length,
# tool count, or missing report section. The same subject must appear twice.
_BYPASSED_CAUSE = re.compile(
    r"(?:绕过|未经过|不经过|没有走)([\w.]{2,32})[，,。][ \t]*(?:却|但)?(?:根因是|归因于|一定是)\1"
)
_INVARIANT = re.compile(
    r"(?:保持|保证)([\w.]{1,24})不变[，,]\s*(?:但|却|同时)?(?:使|让|导致)?\1(?:变为|增大|缩小|减少|增加)"
)
# An admitted uncertainty followed by a definitive causal conclusion, a
# mandatory implementation change, or a guaranteed measurement.
_UNCHECKED = re.compile(
    r"(?:尚?未(?:验证|核实|实测)|没有证据)[^，,。；\n]{0,24}[，,]\s*(?:但|却|仍|就){0,2}"
    r"(?:(?P<metric>保证[^，,。；\n]{0,32}\d)|断定|确定根因|根因是|必须(?:新增|加|改|重构|引入))"
)
_QUOTED = re.compile(r"```[\s\S]*?(?:```|\Z)|`[^`\n]*`|「[^」\n]*」|“[^”\n]*”|^\s*>.*$", re.M)


def _evidence_gap(reply: str) -> str:
    for sentence in re.split(r"[！；\n]|(?<=[？?])", _QUOTED.sub("", reply)):
        if not sentence or sentence.rstrip().endswith(("?", "？", "吗")):
            continue
        if _BYPASSED_CAUSE.search(sentence):
            return _CHALLENGE_CHECKS + "归因环节被当前路径绕过。仅核对可达调用或共享状态，否则撤回归因。"
        if _INVARIANT.search(sentence):
            return _CHALLENGE_CHECKS + "同一量被说成不变又发生变化。对照边界两侧的同一输入，定位不变量首次失效处或标待测。"
        claim = _UNCHECKED.search(sentence)
        if claim:
            if claim["metric"]:
                return _CHALLENGE_CHECKS + "指标未实测却作保证。请引用已有测量条件和结果，缺失则改为待测目标。"
            return CHALLENGE_REASON
    return ""


def _collect_session_paths(payload: dict[str, Any], fallback_cwd: str = "") -> list[str]:
    candidates: list[str] = []
    for key in ("cwd", "workspacePath", "workspace_path", "projectDir", "project_dir"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            candidates.append(val.strip())
    for key in ("workspacePaths", "workspace_paths"):
        vals = payload.get(key)
        if isinstance(vals, list):
            for item in vals:
                if isinstance(item, str) and item.strip():
                    candidates.append(item.strip())
    if not candidates and fallback_cwd:
        candidates.append(fallback_cwd)
    return candidates


def _is_orca_bot_session(payload: dict[str, Any], fallback_cwd: str = "") -> bool:
    return any(ORCA_BOT_DIR_RE.search(p) for p in _collect_session_paths(payload, fallback_cwd))


def _is_orca_host(payload: dict[str, Any], transcript_path: str, fallback_cwd: str = "") -> bool:
    if transcript_path and ORCA_HOST_PATH_RE.search(transcript_path):
        return True
    return any(ORCA_HOST_PATH_RE.search(p) for p in _collect_session_paths(payload, fallback_cwd))


def _is_non_plan_feedback_artifact(path_str: str, meta: dict[str, Any]) -> bool:
    basename = re.split(r"[\\/]", path_str)[-1] if path_str else ""
    summary = str(meta.get("Summary", "") or "")
    return bool(
        (basename and NON_PLAN_ARTIFACT_NAME_RE.search(basename))
        or (summary and NON_PLAN_ARTIFACT_SUMMARY_RE.search(summary))
    )


def _classify_edit_tool(name: str, args: dict[str, Any]) -> tuple[bool, bool]:
    if name in ("write_file", "edit_file", "Write", "Edit", "MultiEdit", "NotebookEdit"):
        raw_path = args.get("Path", args.get("path", args.get("file_path", "")))
        path_val = str(_unquote_arg(raw_path) or "")
        meta = _unquote_arg(args.get("ArtifactMetadata"))
        req_fb = isinstance(meta, dict) and bool(meta.get("RequestFeedback"))
        if _is_plan_path(path_val):
            return (True, False)
        if req_fb:
            if _is_non_plan_feedback_artifact(path_val, meta):
                return (False, False)
            return (True, False)
        if _is_non_code_draft_path(path_val):
            return (False, False)
        return (False, True)
    if name == "apply_edits":
        edits = _unquote_arg(args.get("edits"))
        if not isinstance(edits, list):
            return (False, True)
        saw_plan = saw_code = False
        for item in edits:
            path_val = str(item.get("path", "")) if isinstance(item, dict) else ""
            if _is_plan_path(path_val):
                saw_plan = True
            elif not _is_non_code_draft_path(path_val):
                saw_code = True
        return (saw_plan, saw_code)
    return (False, True)


def _is_plan_create_cmd(cmd: str) -> bool:
    return bool(HARNESS_PLAN_CREATE_RE.search(cmd)) and "--dry-run" not in cmd


def _classify_cmd_tool(args: dict[str, Any]) -> bool:
    cmd_val = _unquote_arg(args.get("CommandLine", args.get("command", args.get("cmd", ""))))
    if isinstance(cmd_val, str) and _is_plan_create_cmd(cmd_val):
        return True
    commands = _unquote_arg(args.get("commands"))
    if isinstance(commands, list):
        return any(
            isinstance(entry, dict) and _is_plan_create_cmd(str(entry.get("command", "")))
            for entry in commands
        )
    return False


def _read_jsonl(transcript_path: str) -> list[dict[str, Any]]:
    path = Path(transcript_path)
    if not transcript_path or not path.is_file():
        return []
    entries: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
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
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") in ("text", "output_text", "input_text"):
                text = item.get("text")
                if isinstance(text, str) and text.strip():
                    parts.append(text.strip())
        return "\n".join(parts)
    return ""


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
        return
    if name == "exec":
        raw = str(args.get("input", "") or args.get("code", "") or "")
        for tool, params in _exec_calls(raw):
            _record_tool_call(tool, params, state)
        return
    if name in EDIT_TOOLS:
        is_plan, is_code = _classify_edit_tool(name, args)
        state["created_plan"] = state["created_plan"] or is_plan
        state["edited_code"] = state["edited_code"] or is_code
        return
    if name in READ_OR_SEARCH_TOOLS:
        state["inspected_code"] = True
    if name in CMD_TOOLS and _classify_cmd_tool(args):
        state["created_plan"] = True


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
            if not text or _is_challenge(text) or _is_codex_system_user_text(text):
                return (False, "")
            return (True, text)
        return (False, "")
    if etype == "user/message":
        data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
        src = data.get("source") if isinstance(data.get("source"), dict) else {}
        if src.get("kind") != "user":
            return (False, "")
        text = _extract_user_text(_extract_content_text(data.get("content")))
        if not text or _is_challenge(text):
            return (False, "")
        return (True, text)
    msg = entry.get("message") if isinstance(entry.get("message"), dict) else entry
    role = msg.get("role") or etype
    if role != "user":
        return (False, "")
    content = msg.get("content")
    if isinstance(content, list) and all(
        isinstance(b, dict) and b.get("type") == "tool_result" for b in content
    ):
        return (False, "")
    text = _extract_user_text(_extract_content_text(content))
    if _is_challenge(text):
        return (False, "")
    return (bool(text), text)


def _entry_contains_challenge(entry: dict[str, Any]) -> bool:
    data = entry.get("data") if isinstance(entry.get("data"), dict) else None
    pl = entry.get("payload") if isinstance(entry.get("payload"), dict) else None
    for candidate in (
        entry.get("content"),
        entry["message"].get("content") if isinstance(entry.get("message"), dict) else None,
        data.get("content") if data else None,
        pl.get("content") if pl else None,
    ):
        if _is_challenge(_extract_content_text(candidate)):
            return True
    return False


def _parse_args_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            loaded = json.loads(raw)
            if isinstance(loaded, dict):
                return loaded
        except json.JSONDecodeError:
            return {"input": raw}
    return {}


def _extract_turn_summary(entries: list[dict[str, Any]]) -> tuple[str, dict[str, Any]]:
    last_user_idx, user_text = -1, ""
    for idx, entry in enumerate(entries):
        is_human, text = _is_human_turn_entry(entry)
        if is_human:
            last_user_idx, user_text = idx, text
    turn_entries = entries[last_user_idx + 1 :] if last_user_idx >= 0 else entries
    state: dict[str, Any] = {
        "created_plan": False, "edited_code": False,
        "inspected_code": False, "asked_user": False,
        "already_challenged": False, "last_user_idx": last_user_idx, "final_reply": "",
    }
    for entry in turn_entries:
        etype = entry.get("type")
        if etype == "PLANNER_RESPONSE":
            text = _extract_content_text(entry.get("content"))
            if text:
                state["final_reply"] = text
            for call in entry.get("tool_calls") or []:
                if isinstance(call, dict):
                    _record_tool_call(str(call.get("name", "")), call.get("args") or {}, state)
            continue
        if etype == "response_item":
            pl = entry.get("payload") if isinstance(entry.get("payload"), dict) else {}
            ptype = pl.get("type")
            if ptype == "message" and pl.get("role") == "assistant":
                text = _extract_content_text(pl.get("content"))
                if text:
                    state["final_reply"] = text
            elif ptype in ("function_call", "custom_tool_call"):
                raw_args = pl.get("arguments") if ptype == "function_call" else pl.get("input")
                _record_tool_call(str(pl.get("name", "")), _parse_args_dict(raw_args), state)
            elif _entry_contains_challenge(entry):
                state["already_challenged"] = True
            continue
        if etype == "assistant/message":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            msg_obj = data.get("message") if isinstance(data.get("message"), dict) else data
            text = _extract_content_text(msg_obj.get("content"))
            if text:
                state["final_reply"] = text
            continue
        if etype == "tool/call":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            _record_tool_call(str(data.get("name", "")), _parse_args_dict(data.get("arguments")), state)
            continue
        msg = entry.get("message") if isinstance(entry.get("message"), dict) else entry
        if (msg.get("role") or etype) == "assistant":
            content = msg.get("content")
            text = _extract_content_text(content)
            if text:
                state["final_reply"] = text
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        inp = block.get("input") if isinstance(block.get("input"), dict) else {}
                        _record_tool_call(str(block.get("name", "")), inp, state)
            continue
        if _entry_contains_challenge(entry):
            state["already_challenged"] = True
    return (user_text, state)


def _guard_cache_path() -> Path:
    return Path(tempfile.gettempdir()) / "docs-harness-stop-hook-guard.json"


def _loop_guard_seen(key: str, *, now: float | None = None, cache_path: Path | None = None) -> bool:
    """进程外单轮防重兜底：防止个别宿主桥接遗漏 stop_hook_active 导致循环。"""
    ts = time.time() if now is None else now
    path = cache_path or _guard_cache_path()
    records: dict[str, float] = {}
    if path.is_file():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                records = {
                    str(k): float(v)
                    for k, v in loaded.items()
                    if isinstance(v, (int, float)) and ts - float(v) < LOOP_GUARD_TTL_SECONDS
                }
        except (OSError, ValueError, TypeError):
            records = {}
    if key in records:
        return True
    records[key] = ts
    if len(records) > LOOP_GUARD_MAX_ENTRIES:
        ordered = sorted(records.items(), key=lambda item: item[1], reverse=True)
        records = dict(ordered[:LOOP_GUARD_MAX_ENTRIES])
    try:
        path.write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass
    return False


def _detect_dialect(payload: dict[str, Any]) -> str:
    if any(k in payload for k in ("hookEventName", "continuationActive", "terminationReason", "lastUserInput")):
        return "antigravity"
    return "claude"


def _loop_guard_digest(
    payload: dict[str, Any],
    transcript_path: str,
    last_user_idx: int,
    user_text: str,
    final_reply: str,
) -> str:
    session = str(
        payload.get("conversationId")
        or payload.get("session_id")
        or transcript_path
        or payload.get("cwd")
        or ""
    )
    turn_sig = (
        f"u{last_user_idx}:{user_text[:120]}"
        if last_user_idx >= 0
        else str(payload.get("turn_id") or user_text[:120] or final_reply[:120])
    )
    return hashlib.sha256(f"{session}|{turn_sig}".encode("utf-8", errors="replace")).hexdigest()[:24]


def evaluate_stop(
    payload: dict[str, Any],
    *,
    guard_cache_path: Path | None = None,
    fallback_cwd: str = "",
) -> dict[str, Any]:
    """根据 Stop 钩子 stdin 载荷决定放行 `{}` 或打回 1 轮反证。"""
    if _is_orca_bot_session(payload, fallback_cwd):
        return {}
    dialect = _detect_dialect(payload)
    if dialect == "antigravity":
        if payload.get("terminationReason") != "NO_TOOL_CALL":
            return {}
        if payload.get("fullyIdle") is False or payload.get("continuationActive"):
            return {}
    else:
        if payload.get("stop_hook_active"):
            return {}

    transcript_path = str(payload.get("transcriptPath") or payload.get("transcript_path") or "")
    entries = _read_jsonl(transcript_path)
    transcript_user, state = _extract_turn_summary(entries)
    inline_summary = payload.get("turn_summary")
    if isinstance(inline_summary, dict):
        for key in ("created_plan", "edited_code", "inspected_code", "asked_user", "already_challenged"):
            if key in inline_summary:
                state[key] = bool(state[key] or inline_summary[key])
    raw_user = str(payload.get("lastUserInput") or payload.get("prompt") or "")
    user_text = _extract_user_text(raw_user) or transcript_user
    final_reply = state["final_reply"] or str(payload.get("last_assistant_message") or "").strip()

    if user_text and (
        OPT_OUT_RE.search(user_text)
        or (len(user_text) <= MAX_MANUAL_CHALLENGE_CHARS and MANUAL_CHALLENGE_RE.search(user_text))
    ):
        return {}
    if state["already_challenged"] or state["asked_user"]:
        return {}

    reason = _evidence_gap(final_reply)
    if not reason:
        return {}
    digest = _loop_guard_digest(payload, transcript_path, state["last_user_idx"], user_text, final_reply)
    if _loop_guard_seen(digest, cache_path=guard_cache_path):
        return {}
    if dialect == "antigravity":
        if not _is_orca_host(payload, transcript_path, fallback_cwd):
            reason += _AGY_SUFFIX
        return {"decision": "continue", "reason": reason}
    return {"decision": "block", "reason": reason}


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        result = evaluate_stop(payload, fallback_cwd=os.getcwd()) if isinstance(payload, dict) else {}
    except Exception:
        result = {}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
