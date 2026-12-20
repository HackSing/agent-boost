#!/usr/bin/env python3
"""Antigravity 轻量上下文水位与单轮工具循环熔断 PreInvocation 钩子。

1. 上下文水位（invocationNum == 0 且 lastUserInput 非空）：
   读取 transcriptPath 末尾 256 KB 的最新实测上下文 Token（input_tokens + cache_read_tokens）；
   首次跨越 200k / 350k 阈值时通过 metadata.user_markdown 向用户渲染 1 行 /compact 提示，
   且 systemMessage 置空 ""，不向模型注入任何文本也不破坏提示词缓存；/compact 回落至 120k 以下后自动重置。
2. 单轮工具循环熔断提醒（invocationNum >= LOOP_MIN_INVOCATIONS）：
   当单轮出现同一文件重复读取过多、或长时间无改码高步数工具循环时，注入一次简明 systemMessage
   要求暂停继续扫文件、盘点已确认不变量与最小判别实验并尽快向用户收口汇报；带冷却与次数上限且 fail-open。

任意异常 fail-open 返回 `{}`，绝不阻塞正常对话。
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import Any

CONTEXT_WARN_TOKENS = 200_000
CONTEXT_HIGH_TOKENS = 350_000
CONTEXT_RESET_TOKENS = 120_000
HEAD_SCAN_BYTES = 8_192
TAIL_READ_BYTES = 262_144
STATE_FILENAME = ".context_budget_state.json"
STATE_MAX_CONVERSATIONS = 64

LOOP_MIN_INVOCATIONS = 12
LOOP_SAME_FILE_READ_THRESHOLD = 10
LOOP_NO_EDIT_INVOCATIONS = 24
LOOP_NO_EDIT_TOOL_CALLS = 45
LOOP_EXTREME_INVOCATIONS = 60
LOOP_EXTREME_TOOL_CALLS = 120
LOOP_COOLDOWN_INVOCATIONS = 16
LOOP_MAX_REMINDERS_PER_TURN = 2
LOOP_TAIL_READ_BYTES = 1_048_576
_READ_FILE_TOOLS = frozenset({"read_file", "view_file"})
_EDIT_TOOLS = frozenset({"edit_file", "write_file", "apply_edits"})
_FAST_PREFIXES = ("mcp_agy-fast_fast_", "mcp_agent-fast_fast_", "mcp__agent-fast__", "mcp__agent_fast__", "mcp__agy-fast__")
_SCRATCH_MARKERS = ("/scratch/", "\\scratch\\", "/.docs-harness/", "\\.docs-harness\\")


def _is_main_session_transcript(path: Path) -> bool:
    """确认日志属于含显式 USER_INPUT 的主会话，自动跳过子智能体。"""
    try:
        with path.open("rb") as handle:
            head = handle.read(HEAD_SCAN_BYTES)
    except OSError:
        return False
    return b'"type":"USER_INPUT"' in head or b'"type": "USER_INPUT"' in head


def read_latest_context_tokens(transcript_path: str | Path) -> int | None:
    """读取 transcript 末尾最新一次 PLANNER_RESPONSE 的总上下文 Token 数；若刚发生压缩返回 0。"""
    path = Path(transcript_path)
    if not transcript_path or not path.is_file():
        return None
    if not _is_main_session_transcript(path):
        return None
    try:
        with path.open("rb") as handle:
            size = handle.seek(0, os.SEEK_END)
            start = max(0, size - TAIL_READ_BYTES)
            handle.seek(start)
            chunk = handle.read()
    except OSError:
        return None
    lines = chunk.decode("utf-8", errors="replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]
    for raw in reversed(lines):
        raw = raw.strip()
        if not raw:
            continue
        try:
            entry = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict):
            continue
        step_type = entry.get("type")
        if step_type == "CHECKPOINT":
            return 0
        if step_type == "PLANNER_RESPONSE":
            in_tok = int(entry.get("input_tokens") or 0)
            ca_tok = int(entry.get("cache_read_tokens") or 0)
            return in_tok + ca_tok
    return None


def _resolve_state_path(payload: dict[str, Any], override: Path | None) -> Path:
    if override is not None:
        return override
    artifact_dir = str(payload.get("artifactDirectoryPath") or "").strip()
    if artifact_dir:
        return Path(artifact_dir) / "scratch" / STATE_FILENAME
    return Path(tempfile.gettempdir()) / "docs-harness-context-budget-state.json"


def _load_state(path: Path) -> dict[str, dict[str, Any]]:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(loaded, dict):
        return {}
    return {str(k): v for k, v in loaded.items() if isinstance(v, dict)}


def _save_state(path: Path, state: dict[str, dict[str, Any]]) -> None:
    if len(state) > STATE_MAX_CONVERSATIONS:
        ordered = sorted(
            state.items(),
            key=lambda item: float(item[1].get("updated_at") or 0),
            reverse=True,
        )
        state = dict(ordered[:STATE_MAX_CONVERSATIONS])
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _format_notice(ctx_tokens: int, level: str) -> str:
    k_val = round(ctx_tokens / 1000)
    if level == "350k":
        return (
            f"> ⚠️ **上下文高水位提醒**：当前会话已达约 **{k_val}k tokens**"
            "（逼近自动压缩上限，继续堆叠易触发中途强制压缩返工并显著拖慢响应）。"
            "建议本轮结束后立即执行 `/compact` 或新开会话。"
        )
    return (
        f"> 💡 **上下文水位提醒**：当前会话已达约 **{k_val}k tokens**"
        "（长上下文会拉高响应耗时与缓存过期重算成本）。"
        "如即将切换阶段（如原型定稿转方案、或实施转收尾），建议本轮结束后执行 `/compact` 或新开会话。"
    )


def _normalize_tool_name(name: str) -> str:
    for prefix in _FAST_PREFIXES:
        if name.startswith(prefix):
            return name[len(prefix):]
    return name


def _clean_path_arg(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        try:
            unquoted = json.loads(text)
            if isinstance(unquoted, str):
                return unquoted.strip()
        except json.JSONDecodeError:
            pass
    return text


def _read_tail_entries(path: Path, max_bytes: int) -> tuple[int, list[dict[str, Any]]] | None:
    try:
        with path.open("rb") as handle:
            size = handle.seek(0, os.SEEK_END)
            start = max(0, size - max_bytes)
            handle.seek(start)
            chunk = handle.read()
    except OSError:
        return None
    lines = chunk.decode("utf-8", errors="replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]
    entries: list[dict[str, Any]] = []
    for raw in lines:
        if not raw.strip():
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            entries.append(obj)
    return (start, entries)


def inspect_current_turn_loop(transcript_path: str | Path) -> dict[str, Any] | None:
    """读取主会话当前轮尾部的工具调用与同文件重复读统计。"""
    path = Path(transcript_path)
    if not transcript_path or not path.is_file() or not _is_main_session_transcript(path):
        return None
    loaded = _read_tail_entries(path, LOOP_TAIL_READ_BYTES)
    if loaded is None:
        return None
    start, entries = loaded
    last_user_idx, last_user_text = -1, ""
    for idx, obj in enumerate(entries):
        if obj.get("type") == "USER_INPUT":
            last_user_idx, last_user_text = idx, str(obj.get("content") or "")[:120]
    reads: Counter[str] = Counter()
    total_tool_calls, edited_source = 0, False
    for entry in entries[last_user_idx + 1 :] if last_user_idx >= 0 else entries:
        if entry.get("type") != "PLANNER_RESPONSE":
            continue
        for call in entry.get("tool_calls") or []:
            if not isinstance(call, dict):
                continue
            total_tool_calls += 1
            tname = _normalize_tool_name(str(call.get("name") or ""))
            args = call.get("args") if isinstance(call.get("args"), dict) else {}
            if tname in _READ_FILE_TOOLS:
                rp = _clean_path_arg(args.get("Path") or args.get("path"))
                if rp:
                    reads[rp] += 1
            elif tname in _EDIT_TOOLS:
                rp = _clean_path_arg(args.get("Path") or args.get("path"))
                if tname == "apply_edits" or (rp and not any(m in rp for m in _SCRATCH_MARKERS)):
                    edited_source = True
    top_path, max_same = reads.most_common(1)[0] if reads else ("", 0)
    anchor_src = f"{start}:{last_user_idx}:{last_user_text}"
    return {
        "turn_anchor": hashlib.sha256(anchor_src.encode("utf-8", errors="replace")).hexdigest()[:16],
        "total_tool_calls": total_tool_calls,
        "read_calls": sum(reads.values()),
        "max_same_file_reads": max_same,
        "top_read_name": Path(top_path).name if top_path else "",
        "edited_source": edited_source,
    }


def _loop_trigger_reason(invocation_num: int, stats: dict[str, Any]) -> str:
    if stats["max_same_file_reads"] >= LOOP_SAME_FILE_READ_THRESHOLD:
        return "same_file_reads"
    if (
        invocation_num >= LOOP_NO_EDIT_INVOCATIONS
        and stats["total_tool_calls"] >= LOOP_NO_EDIT_TOOL_CALLS
        and not stats["edited_source"]
    ):
        return "no_edit_loop"
    if invocation_num >= LOOP_EXTREME_INVOCATIONS and stats["total_tool_calls"] >= LOOP_EXTREME_TOOL_CALLS:
        return "extreme_steps"
    return ""


def _format_loop_reminder(invocation_num: int, stats: dict[str, Any], reason: str) -> tuple[str, str]:
    total_tc = stats["total_tool_calls"]
    max_same = stats["max_same_file_reads"]
    top_name = stats["top_read_name"]
    if reason == "same_file_reads" and top_name:
        detail = f"单文件 `{top_name}` 已被重复读取 {max_same} 次（累计工具调用 {total_tc} 次）"
    else:
        detail = f"已连续执行 {invocation_num} 步模型调用、{total_tc} 次工具调用"
    sys_msg = (
        f"[Docs Harness 循环熔断提醒] 本轮{detail}，尚未向用户收口。请立刻暂停继续盲扫文件："
        "1) 盘点已确认的不变量与首个偏差点；2) 若仍有竞争假设，只选成本最低的 1 个最小判别实验；"
        "3) 若已足以定性或受限于环境，立刻整理已有实证与缺口向用户汇报，停止空转读文件。"
    )
    user_md = (
        f"> 🛑 **单轮循环熔断提醒**：本轮{detail}，"
        "已提示助手暂停继续重复读取、盘点已知不变量并尽快收口汇报。"
    )
    return (sys_msg, user_md)


def _evaluate_tool_loop(
    payload: dict[str, Any],
    invocation_num: int,
    *,
    state_path: Path | None,
) -> dict[str, Any]:
    if invocation_num < LOOP_MIN_INVOCATIONS:
        return {}
    transcript_path = str(payload.get("transcriptPath") or "").strip()
    stats = inspect_current_turn_loop(transcript_path)
    if not stats:
        return {}
    reason = _loop_trigger_reason(invocation_num, stats)
    if not reason:
        return {}
    conv_id = str(payload.get("conversationId") or transcript_path)
    resolved_state = _resolve_state_path(payload, state_path)
    state = _load_state(resolved_state)
    record = dict(state.get(conv_id) or {})
    loop_rec = record.get("loop") if isinstance(record.get("loop"), dict) else {}
    anchor = stats["turn_anchor"]
    if loop_rec.get("anchor") == anchor:
        count = int(loop_rec.get("count") or 0)
        last_inv = int(loop_rec.get("last_inv") or -999)
    else:
        count, last_inv = 0, -999
    if count >= LOOP_MAX_REMINDERS_PER_TURN or (invocation_num - last_inv) < LOOP_COOLDOWN_INVOCATIONS:
        return {}
    record["loop"] = {"anchor": anchor, "count": count + 1, "last_inv": invocation_num}
    record["updated_at"] = time.time()
    state[conv_id] = record
    _save_state(resolved_state, state)
    sys_msg, user_md = _format_loop_reminder(invocation_num, stats, reason)
    return {
        "injectSteps": [
            {"systemMessage": {"systemMessage": sys_msg, "metadata": {"user_markdown": user_md}}}
        ]
    }


def evaluate_pre_invocation(
    payload: dict[str, Any],
    *,
    state_path: Path | None = None,
) -> dict[str, Any]:
    """根据 Antigravity PreInvocation stdin 载荷返回 `{}`、水位提示或单轮循环熔断提醒。"""
    invocation_num = int(payload.get("invocationNum") or 0)
    if invocation_num > 0:
        return _evaluate_tool_loop(payload, invocation_num, state_path=state_path)
    if not str(payload.get("lastUserInput") or "").strip():
        return {}
    transcript_path = str(payload.get("transcriptPath") or "").strip()
    latest_ctx = read_latest_context_tokens(transcript_path)
    if latest_ctx is None:
        return {}

    conv_id = str(payload.get("conversationId") or transcript_path)
    resolved_state = _resolve_state_path(payload, state_path)
    state = _load_state(resolved_state)
    record = dict(state.get(conv_id) or {})
    notified = set(str(x) for x in record.get("notified", []) if isinstance(x, str))

    if latest_ctx < CONTEXT_RESET_TOKENS:
        if notified:
            record.pop("notified", None)
            if record.get("loop"):
                state[conv_id] = record
            else:
                state.pop(conv_id, None)
            _save_state(resolved_state, state)
        return {}

    if latest_ctx >= CONTEXT_HIGH_TOKENS:
        level, mark = "350k", ("200k", "350k")
    elif latest_ctx >= CONTEXT_WARN_TOKENS:
        level, mark = "200k", ("200k",)
    else:
        return {}

    if level in notified:
        return {}

    record["notified"] = sorted(notified | set(mark))
    record["updated_at"] = time.time()
    state[conv_id] = record
    _save_state(resolved_state, state)
    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {"user_markdown": _format_notice(latest_ctx, level)},
                }
            }
        ]
    }


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        result = evaluate_pre_invocation(payload) if isinstance(payload, dict) else {}
    except Exception:
        result = {}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
