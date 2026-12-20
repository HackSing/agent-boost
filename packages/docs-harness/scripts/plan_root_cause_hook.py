#!/usr/bin/env python3
"""跨宿主防治标 Stop Hook：证据缺口定向补查 + 未改码方案/根因单次反证 + 轻量诊断日志。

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
DIAG_LOG_MAX_BYTES = 262_144
DIAG_LOG_ENV = "DOCS_HARNESS_HOOK_LOG"

_CHALLENGE_CHECKS = "[Docs Harness 补查]"
_LEGACY_MARKER = "这是最小的治本方案吗？请只做 1 轮"
CHALLENGE_REASON = _CHALLENGE_CHECKS + "尚未验证却已定论。仅补能区分解释的链路证据，无法核实则改为假设并给最小实验。"
PLAN_CHALLENGE_REASON = (
    _CHALLENGE_CHECKS + "请对当前方案做 1 轮系统性全链路治本核查："
    "① 查清根因与真源：找到真正出错的源头和状态归属；凡因底层、框架、三方库或旧注释“做不到”而绕行的，必须直接读一手源码核实。"
    "② 顺着调用链查全：区分实际执行到的调用和无关定义，排查同类入口、上下游路径及调用方，说明哪些一并修复、哪些排除及理由。"
    "③ 在根因层做最小修复：去掉只遮住症状的局部特判、假状态和临时兜底，并说明当前问题与同类场景如何验证。"
    "④ 如实收口并守边界：已核实无误直接维持方案收口，未验证项标“待测”并给最小实验；若原任务只要方案，不要改代码。"
)
_AGY_SUFFIX = "保留自包含结论，前文会折叠到 Worked for。"
ANTIGRAVITY_CHALLENGE_REASON = CHALLENGE_REASON + _AGY_SUFFIX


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


OPT_OUT_RE = re.compile(r"(不用反证|跳过反证|别反证|直接给结论|skip\s+challenge)", re.IGNORECASE)
MANUAL_CHALLENGE_RE = re.compile(
    r"^(?:请)?(?:再)?(?:检查|核查|确认)?(?:一下)?(?:这)?(?:是否|是)?(?:最小的?|系统性的?)治本(?:方案)?(?:吗|了吗)?[？?。！!]*$"
)
ORCA_BOT_DIR_RE = re.compile(r"(^|[\\/])\.orca[\\/]bots([\\/]|$)", re.IGNORECASE)
ORCA_HOST_PATH_RE = re.compile(r"(^|[\\/])orca[\\/](agy-sessions|claude-agent-view|chat-scratch)([\\/]|$)", re.IGNORECASE)
PLAN_PATH_RE = re.compile(
    r"(^|[\\/])(docs[\\/]plans[\\/].+\.(md|json)|brain[\\/][^\\/]+[\\/][^\\/]*plan[^\\/]*\.md|implementation_plan\.md)$",
    re.IGNORECASE,
)
NON_CODE_DRAFT_PATH_RE = re.compile(r"(^|[\\/])\.docs-harness[\\/](inputs|tasks|reports)[\\/]", re.IGNORECASE)
NON_PLAN_ARTIFACT_NAME_RE = re.compile(r"(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot)", re.IGNORECASE)
NON_PLAN_ARTIFACT_SUMMARY_RE = re.compile(r"(模拟图|效果图|设计图|原型图|视觉.{0,4}预览|交互原型|生图|mockup|wireframe|visual\s+preview)", re.IGNORECASE)
HARNESS_PLAN_CREATE_RE = re.compile(r"harness\.py\s+plan\s+create\b", re.IGNORECASE)
USER_REQUEST_BLOCK_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)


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


_BYPASSED_CAUSE = re.compile(
    r"(?:绕过|未经过|不经过|没有走)([\w.]{2,32})[，,。][ \t]*(?:却|但)?(?:根因是|归因于|一定是)\1"
)
_BYPASS_SUBJECT_RE = re.compile(r"(?<!没有)(?<!不会)(?<!并未)(?:绕过了?|未经过|不经过|没有走)([\w.]{2,24})")
_CAUSE_ASSERT_RE = re.compile(r"(?:根因(?:是|在|出在)|归因于|元凶是|一定是)[^。！？；\n]{0,28}")
_CAUSE_NEGATE_RE = re.compile(r"(?:不能归因|不能把.{0,8}归因|不应归因|排除|并非|不是.{0,4}根因)")
_INVARIANT = re.compile(
    r"(?:保持|保证)([\w.]{1,24})不变[，,]\s*(?:但|却|同时)?(?:使|让|导致)?\1(?:变为|增大|缩小|减少|增加)"
)
_UNCHECKED = re.compile(
    r"(?:尚?未(?:验证|核实|实测)|没有证据)[^，,。；\n]{0,24}[，,]\s*(?:但|却|仍|就){0,2}"
    r"(?:(?P<metric>保证[^，,。；\n]{0,32}\d)|断定|确定根因|根因是|必须(?:新增|加|改|重构|引入))"
)
_UNVERIFIED_ADMIT_RE = re.compile(r"(?:尚?未(?:实测|做实测)|没有实测数据|缺少实测)")
_METRIC_GUARANTEE_RE = re.compile(r"(?:保证|确保|可将[^。；\n]{0,16}(?:降至|控制在|稳定在))[^。；\n]{0,20}\d")
_METRIC_HEDGE_RE = re.compile(r"(?:不能保证|无法保证|均?待测|待验证|预期|目标|估算)")
_WORKAROUND_ADMIT_RE = re.compile(
    r"(?:(?:不改|暂不动|绕过)底层[^。；\n]{0,24}(?:兜底|重试|缓存|补丁|假状态|特判)|"
    r"先在上层(?:加|做|用|缓存)[^。；\n]{0,16}(?:兜底|重试|补丁|特判|假状态)|"
    r"新增重试队列.{0,12}补丁)"
)
_NEGATED_WORKAROUND_RE = re.compile(r"(?:不再|移除|避免|不要|弃用|去掉|禁止|并非)")
_CLOSEOUT_HEAD_RE = re.compile(r"(?m)^#{1,4}\s*(?:结果|结论与改动)\b")
_CLOSEOUT_PAIR_RE = re.compile(r"(?m)^#{1,4}\s*(?:局限|要你定|你没要求的改动|验证|未覆盖)\b")
_CLOSEOUT_DONE_RE = re.compile(r"(?:已完成修改|已全部完成|已彻底修复|已落地并通过|退出码[：:]\s*0|全量测试通过|全部单测通过|回归通过)")
_UNEDITED_HOLD_RE = re.compile(r"(?:尚未改动|尚未改代码|先别改代码|停在方案确认门|确认后.{0,8}动手|待你确认后)")
_NEGATED_EDIT_RE = re.compile(r"(?:不做任何.{0,6}改动|无需修改|暂不修改|仅做只读|只读盘点|只读排查|这是一次误触发)")
_PLAN_PROPOSAL_RE = re.compile(
    r"(?m)(?:^(?:#{1,4}\s*|\*\*|[-*]\s*\*\*|\d+[.、]\s*\*\*).*?(?:修复方案|治本方案|治本修复|改造方案|重构方案|"
    r"实施方案|落地方案|方案修订建议|建议修复|下一步怎么治本|一次性根治|系统性.{0,4}治本|具体改动与|修法建议|"
    r"fix\s+plan|remediation\s+plan)|(?:修复方案|治本方案|建议修复方式)[：:])",
    re.IGNORECASE,
)
_ROOT_CAUSE_RE = re.compile(r"(?:已定位根因|定位.{0,6}根因|(?:底层|系统性)根因|根因(?:是|在|出在|如下|汇总|分析|定位)|真正(?:的)?元凶|排查结论)")
_PROPOSED_CHANGE_RE = re.compile(
    r"(?:建议(?:先|按|采用|修改|改为|调整|重构|拆分|移除|统一|补充|新增|直接)|"
    r"确认后.{0,8}(?:动手|执行|改|修)|请你?拍板|等你拍板|改动范围|修改点|具体改动|实施步骤)"
)
_QUOTED = re.compile(r"```[\s\S]*?(?:```|\Z)|`[^`\n]*`|「[^」\n]*」|“[^”\n]*”|^\s*>.*$", re.M)
_BYPASS_MSG = _CHALLENGE_CHECKS + "归因环节被当前路径绕过。仅核对可达调用或共享状态，否则撤回归因。"
_INVARIANT_MSG = _CHALLENGE_CHECKS + "同一量被说成不变又发生变化。对照边界两侧的同一输入，定位不变量首次失效处或标待测。"
_METRIC_MSG = _CHALLENGE_CHECKS + "指标未实测却作保证。请引用已有测量条件和结果，缺失则改为待测目标。"
_WORKAROUND_MSG = _CHALLENGE_CHECKS + "方案以绕过/上层补丁掩盖底层问题。请先核实底层真实约束与状态真源，确无法改动再说明边界。"


def _evidence_gap(reply: str, *, edited_code: bool = False) -> tuple[str, str]:
    cleaned = _QUOTED.sub("", reply)
    sentences = [s.strip() for s in re.split(r"[！；\n]|(?<=[？?])", cleaned) if s.strip()]
    bypass_subjects: set[str] = set()
    admitted_unverified = False
    for sentence in sentences:
        if sentence.endswith(("?", "？", "吗")):
            continue
        if _BYPASSED_CAUSE.search(sentence):
            return (_BYPASS_MSG, "evidence_gap_bypass")
        if _INVARIANT.search(sentence):
            return (_INVARIANT_MSG, "evidence_gap_invariant")
        claim = _UNCHECKED.search(sentence)
        if claim:
            return (_METRIC_MSG, "evidence_gap_metric") if claim["metric"] else (CHALLENGE_REASON, "evidence_gap_unchecked")
        for m in _BYPASS_SUBJECT_RE.finditer(sentence):
            bypass_subjects.add(m.group(1))
        if _UNVERIFIED_ADMIT_RE.search(sentence):
            admitted_unverified = True
        if not edited_code and _WORKAROUND_ADMIT_RE.search(sentence) and not _NEGATED_WORKAROUND_RE.search(sentence):
            return (_WORKAROUND_MSG, "evidence_gap_workaround")
    if bypass_subjects or admitted_unverified:
        for sentence in sentences:
            if sentence.endswith(("?", "？", "吗")):
                continue
            if bypass_subjects and not _CAUSE_NEGATE_RE.search(sentence):
                for cm in _CAUSE_ASSERT_RE.finditer(sentence):
                    if any(subj in cm.group(0) for subj in bypass_subjects):
                        return (_BYPASS_MSG, "evidence_gap_bypass")
            if admitted_unverified and _METRIC_GUARANTEE_RE.search(sentence) and not _METRIC_HEDGE_RE.search(sentence):
                return (_METRIC_MSG, "evidence_gap_metric")
    return ("", "")


def _is_completed_closeout(cleaned: str) -> bool:
    if _UNEDITED_HOLD_RE.search(cleaned):
        return False
    if _CLOSEOUT_HEAD_RE.search(cleaned) and _CLOSEOUT_PAIR_RE.search(cleaned):
        return True
    return bool(_CLOSEOUT_DONE_RE.search(cleaned))


def _plan_proposal_gap(reply: str, state: dict[str, Any]) -> tuple[str, str]:
    if state["edited_code"]:
        return ("", "")
    cleaned = _QUOTED.sub("", reply).strip()
    if not cleaned or _is_completed_closeout(cleaned) or _NEGATED_EDIT_RE.search(cleaned):
        return ("", "")
    if state["created_plan"] and (state["inspected_code"] or len(cleaned) >= 120):
        return (PLAN_CHALLENGE_REASON, "plan_artifact_gate")
    if state["inspected_code"] and len(cleaned) >= 150:
        if _PLAN_PROPOSAL_RE.search(cleaned):
            return (PLAN_CHALLENGE_REASON, "plan_proposal_gate")
        if _ROOT_CAUSE_RE.search(cleaned) and _PROPOSED_CHANGE_RE.search(cleaned):
            return (PLAN_CHALLENGE_REASON, "root_cause_proposal_gate")
    return ("", "")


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


def _classify_edit_tool(name: str, args: dict[str, Any]) -> tuple[bool, bool]:
    if name in ("write_file", "edit_file", "Write", "Edit", "MultiEdit", "NotebookEdit"):
        path_val = str(_unquote_arg(args.get("Path", args.get("path", args.get("file_path", "")))) or "")
        meta = _unquote_arg(args.get("ArtifactMetadata"))
        if _is_plan_path(path_val):
            return (True, False)
        if isinstance(meta, dict) and meta.get("RequestFeedback"):
            return (False, False) if _is_non_plan_feedback_artifact(path_val, meta) else (True, False)
        return (False, False) if _is_non_code_draft_path(path_val) else (False, True)
    if name == "apply_edits":
        edits = _unquote_arg(args.get("edits"))
        if not isinstance(edits, list):
            return (False, True)
        paths = [str(item.get("path", "")) if isinstance(item, dict) else "" for item in edits]
        return (any(_is_plan_path(p) for p in paths), any(not _is_plan_path(p) and not _is_non_code_draft_path(p) for p in paths))
    return (False, True)


def _is_plan_create_cmd(cmd: str) -> bool:
    return bool(HARNESS_PLAN_CREATE_RE.search(cmd)) and "--dry-run" not in cmd


def _classify_cmd_tool(args: dict[str, Any]) -> bool:
    cmd_val = _unquote_arg(args.get("CommandLine", args.get("command", args.get("cmd", ""))))
    if isinstance(cmd_val, str) and _is_plan_create_cmd(cmd_val):
        return True
    commands = _unquote_arg(args.get("commands"))
    return isinstance(commands, list) and any(
        isinstance(e, dict) and _is_plan_create_cmd(str(e.get("command", ""))) for e in commands
    )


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
                    str(k): float(v) for k, v in loaded.items()
                    if isinstance(v, (int, float)) and ts - float(v) < LOOP_GUARD_TTL_SECONDS
                }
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
    home = Path(os.environ.get("DOCS_HARNESS_HOST_HOME", "").strip() or str(Path.home()))
    return home / ".docs-harness" / "logs" / "stop-hook.jsonl"


def _write_diag_log(
    log_path: Path | None, *, dialect: str, termination_reason: str,
    session_key: str, decision: str, reason_code: str, started_perf: float,
) -> None:
    if log_path is None:
        return
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        if log_path.is_file() and log_path.stat().st_size >= DIAG_LOG_MAX_BYTES:
            os.replace(log_path, log_path.with_name(log_path.name + ".1"))
        rec = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "dialect": dialect,
            "termination_reason": termination_reason[:40],
            "session_hash": hashlib.sha256(session_key.encode("utf-8", errors="replace")).hexdigest()[:12] if session_key else "",
            "decision": decision, "reason_code": reason_code,
            "duration_ms": round((time.perf_counter() - started_perf) * 1000.0, 2),
        }
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception:
        pass


def _evaluate_stop_detailed(
    payload: dict[str, Any], *, guard_cache_path: Path | None = None, fallback_cwd: str = "",
) -> tuple[dict[str, Any], str, str, str]:
    dialect = _detect_dialect(payload)
    transcript_path = str(payload.get("transcriptPath") or payload.get("transcript_path") or "")
    skey = _session_key(payload, transcript_path, fallback_cwd)
    if _is_orca_bot_session(payload, fallback_cwd):
        return ({}, dialect, skey, "orca_bot_exempt")
    if dialect == "antigravity":
        if payload.get("terminationReason") != "NO_TOOL_CALL":
            return ({}, dialect, skey, "termination_not_no_tool_call")
        if payload.get("fullyIdle") is False or payload.get("continuationActive"):
            return ({}, dialect, skey, "not_idle_or_continuation")
    elif payload.get("stop_hook_active"):
        return ({}, dialect, skey, "stop_hook_active")

    transcript_user, state = _extract_turn_summary(_read_jsonl(transcript_path))
    inline_summary = payload.get("turn_summary")
    if isinstance(inline_summary, dict):
        for key in ("created_plan", "edited_code", "inspected_code", "asked_user", "already_challenged"):
            if key in inline_summary:
                state[key] = bool(state[key] or inline_summary[key])
    user_text = _extract_user_text(str(payload.get("lastUserInput") or payload.get("prompt") or "")) or transcript_user
    final_reply = state["final_reply"] or str(payload.get("last_assistant_message") or "").strip()

    if user_text and OPT_OUT_RE.search(user_text):
        return ({}, dialect, skey, "user_opt_out")
    if user_text and len(user_text) <= MAX_MANUAL_CHALLENGE_CHARS and MANUAL_CHALLENGE_RE.search(user_text):
        return ({}, dialect, skey, "manual_challenge")
    if state["already_challenged"]:
        return ({}, dialect, skey, "already_challenged")
    if state["asked_user"]:
        return ({}, dialect, skey, "asked_user")

    reason, code = _evidence_gap(final_reply, edited_code=state["edited_code"])
    if not reason:
        reason, code = _plan_proposal_gap(final_reply, state)
    if not reason:
        return ({}, dialect, skey, "no_trigger")
    digest = _loop_guard_digest(payload, transcript_path, state["last_user_idx"], user_text, final_reply)
    if _loop_guard_seen(digest, cache_path=guard_cache_path):
        return ({}, dialect, skey, "duplicate_guard")
    if dialect == "antigravity":
        if not _is_orca_host(payload, transcript_path, fallback_cwd):
            reason += _AGY_SUFFIX
        return ({"decision": "continue", "reason": reason}, dialect, skey, code)
    return ({"decision": "block", "reason": reason}, dialect, skey, code)


def evaluate_stop(
    payload: dict[str, Any],
    *,
    guard_cache_path: Path | None = None,
    fallback_cwd: str = "",
    diag_log_path: Path | None = None,
) -> dict[str, Any]:
    """根据 Stop 钩子 stdin 载荷决定放行 `{}` 或打回 1 轮反证。"""
    started = time.perf_counter()
    result, dialect, skey, code = _evaluate_stop_detailed(payload, guard_cache_path=guard_cache_path, fallback_cwd=fallback_cwd)
    if diag_log_path is not None:
        _write_diag_log(
            diag_log_path, dialect=dialect, termination_reason=str(payload.get("terminationReason") or ""),
            session_key=skey, decision=str(result.get("decision") or "pass"), reason_code=code, started_perf=started,
        )
    return result


def main() -> int:
    started = time.perf_counter()
    dialect, term, skey, code = "unknown", "", "", "invalid_payload"
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if isinstance(payload, dict):
            term = str(payload.get("terminationReason") or "")
            result, dialect, skey, code = _evaluate_stop_detailed(payload, fallback_cwd=os.getcwd())
        else:
            result = {}
    except Exception:
        result, code = {}, "runtime_error"
    _write_diag_log(
        _default_diag_log_path(), dialect=dialect, termination_reason=term,
        session_key=skey, decision=str(result.get("decision") or "pass"), reason_code=code, started_perf=started,
    )
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
