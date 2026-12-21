#!/usr/bin/env python3
"""Antigravity 轻量上下文水位与单轮工具循环熔断 PreInvocation 钩子。

1. 上下文水位（invocationNum == 0 且 lastUserInput 非空）：
   逆序扫描 transcriptPath 末尾的最新实测上下文 Token（input_tokens + cache_read_tokens）；
   首次跨越 200k / 350k 阈值时通过 metadata.user_markdown 向用户渲染 1 行 /compact 提示，
   且 systemMessage 置空 ""，不向模型注入任何文本也不破坏提示词缓存；/compact 回落至 120k 以下后自动重置。
2. 单轮工具循环熔断提醒（invocationNum >= LOOP_MIN_INVOCATIONS）：
   以追加日志中最近一条真实 USER_INPUT 的绝对字节偏移作为不可变轮次真源，基于最近滑动窗口识别
   高置信度原地打转（同文件重叠行段高频回读、连续同报错死磕、或长步数无交付且近期停滞），
   注入带冷却与上限的简明 systemMessage，并记录脱敏本地诊断日志供阈值校准；任意异常 fail-open 返回 `{}`。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import Any, Iterator

CONTEXT_WARN_TOKENS = 200_000
CONTEXT_HIGH_TOKENS = 350_000
CONTEXT_RESET_TOKENS = 120_000
HEAD_SCAN_BYTES = 32_768
TAIL_READ_BYTES = 262_144
TOKEN_SCAN_MAX_BYTES = 2_097_152
TURN_SCAN_CHUNK_BYTES = 262_144
STATE_FILENAME = ".context_budget_state.json"
STATE_MAX_CONVERSATIONS = 64

LOOP_MIN_INVOCATIONS = 12
LOOP_WINDOW_STEPS = 8
LOOP_SAME_FILE_READ_THRESHOLD = 10
LOOP_OVERLAP_READ_THRESHOLD = 4
LOOP_OVERLAP_HARD_THRESHOLD = 6
LOOP_OVERLAP_RATIO_THRESHOLD = 0.4
LOOP_OVERLAP_MIN_COVERAGE = 0.5
LOOP_FAIL_STREAK_THRESHOLD = 4
LOOP_NO_EDIT_INVOCATIONS = 24
LOOP_NO_EDIT_TOOL_CALLS = 45
LOOP_STALL_MAX_NEW_FILES = 2
LOOP_EXTREME_INVOCATIONS = 60
LOOP_EXTREME_TOOL_CALLS = 120
LOOP_COOLDOWN_INVOCATIONS = 16
LOOP_MAX_REMINDERS_PER_TURN = 2
LOOP_DIAG_LOG_ENV = "DOCS_HARNESS_CONTEXT_HOOK_LOG"
_GLOBAL_DIAG_LOG_ENV = "DOCS_HARNESS_HOOK_LOG"
_DIAG_LOG_MAX_BYTES = 262_144
_DEFAULT_READ_SPAN = 800
_FULL_FILE_END = 1_000_000_000

_READ_FILE_TOOLS = frozenset({"read_file", "view_file"})
_EDIT_TOOLS = frozenset({"edit_file", "write_file", "apply_edits"})
_FAST_PREFIXES = (
    "mcp_agy-fast_fast_", "mcp_agent-fast_fast_",
    "mcp__agent-fast__", "mcp__agent_fast__", "mcp__agy-fast__",
)
_SCRATCH_MARKERS = ("/scratch/", "\\scratch\\")
_TS_HEADER_PREFIXES = ("Created At:", "Completed At:", "Command exited with code", "Command output:")
_ERROR_HINT_RE = re.compile(r"(error|exception|failed|failure|traceback|assert|panic|fatal|denied|timeout)", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


def _is_subagent_payload(payload: dict[str, Any]) -> bool:
    root_id = str(payload.get("rootConversationId") or "").strip()
    conv_id = str(payload.get("conversationId") or "").strip()
    return bool(root_id and conv_id and root_id != conv_id)


def _is_main_session_transcript(path: Path) -> bool:
    """确认日志属于含显式 USER_INPUT 的主会话，自动跳过子智能体。"""
    try:
        with path.open("rb") as handle:
            head = handle.read(HEAD_SCAN_BYTES)
    except OSError:
        return False
    return b'"type":"USER_INPUT"' in head or b'"type": "USER_INPUT"' in head


def _iter_lines_reversed(
    path: Path, *, chunk_bytes: int = TURN_SCAN_CHUNK_BYTES, max_bytes: int | None = None,
) -> Iterator[tuple[int, bytes]]:
    """从文件末尾按块逆序产出 `(绝对字节偏移, 原始行字节)`，零整文件加载。"""
    with path.open("rb") as handle:
        file_size = handle.seek(0, os.SEEK_END)
        if file_size <= 0:
            return
        floor = max(0, file_size - max_bytes) if max_bytes is not None else 0
        cursor, carry = file_size, b""
        while cursor > floor:
            read_start = max(floor, cursor - chunk_bytes)
            handle.seek(read_start)
            buf = handle.read(cursor - read_start) + carry
            if read_start > 0:
                nl = buf.find(b"\n")
                if nl == -1:
                    carry, cursor = buf, read_start
                    continue
                carry, complete, base = buf[: nl + 1], buf[nl + 1 :], read_start + nl + 1
            else:
                carry, complete, base = b"", buf, 0
            if complete:
                offset = base + len(complete)
                for raw in reversed(complete.splitlines(keepends=True)):
                    offset -= len(raw)
                    yield (offset, raw)
            cursor = read_start


def read_latest_context_tokens(transcript_path: str | Path) -> int | None:
    """读取 transcript 末尾最新一次 PLANNER_RESPONSE 的总上下文 Token 数；若刚发生压缩返回 0。"""
    path = Path(transcript_path)
    if not transcript_path or not path.is_file() or not _is_main_session_transcript(path):
        return None
    try:
        for _, raw in _iter_lines_reversed(path, chunk_bytes=TAIL_READ_BYTES, max_bytes=TOKEN_SCAN_MAX_BYTES):
            if b"PLANNER_RESPONSE" not in raw and b"CHECKPOINT" not in raw:
                continue
            try:
                entry = json.loads(raw.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict):
                continue
            step_type = entry.get("type")
            if step_type == "CHECKPOINT":
                return 0
            if step_type == "PLANNER_RESPONSE":
                return int(entry.get("input_tokens") or 0) + int(entry.get("cache_read_tokens") or 0)
    except OSError:
        return None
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
    return {str(k): v for k, v in loaded.items() if isinstance(v, dict)} if isinstance(loaded, dict) else {}


def _save_state(path: Path, state: dict[str, dict[str, Any]]) -> None:
    if len(state) > STATE_MAX_CONVERSATIONS:
        ordered = sorted(state.items(), key=lambda item: float(item[1].get("updated_at") or 0), reverse=True)
        state = dict(ordered[:STATE_MAX_CONVERSATIONS])
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _default_diag_log_path() -> Path | None:
    global_off = os.environ.get(_GLOBAL_DIAG_LOG_ENV, "").strip().lower()
    override = os.environ.get(LOOP_DIAG_LOG_ENV, "").strip()
    if global_off in ("0", "off", "false", "none") or override.lower() in ("0", "off", "false", "none"):
        return None
    if override:
        return Path(override)
    home = Path(os.environ.get("DOCS_HARNESS_HOST_HOME", "").strip() or str(Path.home()))
    return home / ".docs-harness" / "logs" / "context-hook.jsonl"


def _write_diag_record(log_path: Path | None, rec: dict[str, Any]) -> None:
    if log_path is None:
        return
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        if log_path.is_file() and log_path.stat().st_size >= _DIAG_LOG_MAX_BYTES:
            os.replace(log_path, log_path.with_name(log_path.name + ".1"))
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception:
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
            return name[len(prefix) :]
    return name


def _parse_json_arg(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    text = raw.strip()
    if len(text) >= 2 and text[0] in ('"', "[", "{") and text[-1] in ('"', "]", "}"):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return raw
    return raw


def _norm_path_key(raw: Any) -> str:
    unquoted = _parse_json_arg(raw)
    if not isinstance(unquoted, str):
        return ""
    text = unquoted.strip().replace("\\", "/")
    while "//" in text and not text.startswith("//"):
        text = text.replace("//", "/")
    return text.lower() if len(text) >= 2 and text[1] == ":" else text


def _parse_int_arg(raw: Any) -> int | None:
    val = _parse_json_arg(raw)
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int):
        return val
    if isinstance(val, str) and val.strip().lstrip("-").isdigit():
        return int(val.strip())
    return None


def _extract_edit_paths(tname: str, args: dict[str, Any]) -> tuple[list[str], bool]:
    if tname == "apply_edits":
        edits = _parse_json_arg(args.get("edits"))
        if not isinstance(edits, list) or not edits:
            return ([], True)
        clean = [p for item in edits if isinstance(item, dict) for p in (_norm_path_key(item.get("path")),) if p]
        return (clean, any(not any(m in p for m in _SCRATCH_MARKERS) for p in clean) if clean else True)
    rp = _norm_path_key(args.get("Path") or args.get("path") or args.get("file_path"))
    return ([rp] if rp else [], bool(rp and not any(m in rp for m in _SCRATCH_MARKERS)))


def _extract_read_interval(args: dict[str, Any]) -> tuple[int, int, int]:
    start = _parse_int_arg(args.get("StartLine") or args.get("start_line"))
    end = _parse_int_arg(args.get("EndLine") or args.get("end_line"))
    byte_off = _parse_int_arg(args.get("ByteOffset") or args.get("byte_offset")) or 0
    if start is None and end is None:
        return (1, _FULL_FILE_END, byte_off)
    if start is None:
        return (1, max(1, end), byte_off)
    if end is None:
        return (max(1, start), max(1, start) + _DEFAULT_READ_SPAN - 1, byte_off)
    lo, hi = min(max(1, start), max(1, end)), max(max(1, start), max(1, end))
    return (lo, hi, byte_off)


def _is_substantial_overlap(cur: tuple[int, int, int], prev_list: list[tuple[int, int, int]]) -> bool:
    cs, ce, cbo = cur
    span = max(1, ce - cs + 1)
    for ps, pe, pbo in prev_list:
        if cbo != pbo and cs == ps and ce == pe:
            continue
        ov = min(ce, pe) - max(cs, ps) + 1
        if ov > 0 and (ov / span) >= LOOP_OVERLAP_MIN_COVERAGE:
            return True
    return False


def _failure_signature(entry: dict[str, Any]) -> str:
    code = entry.get("exit_code")
    if code is None or code == 0:
        return ""
    lines = [
        ln.strip() for ln in str(entry.get("content") or "").splitlines()
        if ln.strip() and not ln.strip().startswith(_TS_HEADER_PREFIXES)
    ]
    picked = next((ln for ln in lines if _ERROR_HINT_RE.search(ln)), lines[0] if lines else "")
    return f"rc={code}:{_SPACE_RE.sub(' ', picked)[:100]}"


def _find_current_turn_entries(path: Path) -> tuple[int, dict[str, Any], list[dict[str, Any]]] | None:
    """逆序定位最近一条经 JSON 校验的 USER_INPUT 及其绝对字节偏移，仅解析本轮增量条目。"""
    try:
        for offset, raw in _iter_lines_reversed(path):
            if b"USER_INPUT" not in raw:
                continue
            try:
                obj = json.loads(raw.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict) or obj.get("type") != "USER_INPUT":
                continue
            with path.open("rb") as handle:
                handle.seek(offset + len(raw))
                tail = handle.read().decode("utf-8", errors="replace").splitlines()
            entries = []
            for line in tail:
                if line.strip():
                    try:
                        item = json.loads(line)
                        if isinstance(item, dict):
                            entries.append(item)
                    except json.JSONDecodeError:
                        pass
            return (offset, obj, entries)
    except OSError:
        return None
    return None


def _collect_turn_steps(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for entry in entries:
        etype = entry.get("type")
        if etype == "PLANNER_RESPONSE":
            current = {"reads": [], "edited_paths": [], "edited_deliverable": False, "tool_calls": 0, "fail_sigs": set()}
            for call in entry.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                current["tool_calls"] += 1
                tname = _normalize_tool_name(str(call.get("name") or ""))
                args = call.get("args") if isinstance(call.get("args"), dict) else {}
                if tname in _READ_FILE_TOOLS:
                    rp = _norm_path_key(args.get("Path") or args.get("path") or args.get("file_path"))
                    if rp:
                        current["reads"].append((rp, _extract_read_interval(args)))
                elif tname in _EDIT_TOOLS:
                    epaths, is_deliv = _extract_edit_paths(tname, args)
                    current["edited_paths"].extend(epaths)
                    current["edited_deliverable"] = current["edited_deliverable"] or is_deliv
            steps.append(current)
        elif etype == "GENERIC" and current is not None:
            sig = _failure_signature(entry)
            if sig:
                current["fail_sigs"].add(sig)
    return steps


def _build_loop_stats(
    steps: list[dict[str, Any]], all_reads: Counter[str], win_redundant: Counter[str],
    win_fail_steps: Counter[str], recent_redundant_files: set[str], counters: dict[str, Any],
) -> dict[str, Any]:
    top_path, max_same = all_reads.most_common(1)[0] if all_reads else ("", 0)
    top_red_path, top_red_count = win_redundant.most_common(1)[0] if win_redundant else ("", 0)
    latest_fails = steps[-1]["fail_sigs"] if steps else set()
    total_win_red, win_reads = sum(win_redundant.values()), counters["win_reads"]
    return {
        "total_tool_calls": sum(s["tool_calls"] for s in steps), "read_calls": sum(all_reads.values()),
        "max_same_file_reads": max_same, "top_read_name": Path(top_path).name if top_path else "",
        "edited_source": counters["edited_deliverable"], "edited_deliverable": counters["edited_deliverable"],
        "recent_reads": win_reads, "recent_redundant_reads": total_win_red,
        "recent_redundant_ratio": round(total_win_red / win_reads, 3) if win_reads else 0.0,
        "top_redundant_name": Path(top_red_path).name if top_red_path else "",
        "top_redundant_reads": top_red_count,
        "top_redundant_active": bool(top_red_path and top_red_path in recent_redundant_files),
        "recent_new_files": counters["win_new_files"], "recent_deliverable_edits": counters["recent_deliv_edits"],
        "window_deliverable_edits": counters["win_deliv_edits"], "recent_failed_steps": counters["win_failed_steps"],
        "top_fail_streak": max((win_fail_steps[s] for s in latest_fails), default=0),
    }


def _analyze_steps(steps: list[dict[str, Any]]) -> dict[str, Any]:
    win_start, tail_start, edit_tail = max(0, len(steps) - LOOP_WINDOW_STEPS), max(0, len(steps) - 2), max(0, len(steps) - 4)
    seen_ranges: dict[str, list[tuple[int, int, int]]] = {}
    seen_files: set[str] = set()
    all_reads: Counter[str] = Counter()
    win_redundant: Counter[str] = Counter()
    win_fail_steps: Counter[str] = Counter()
    recent_redundant_files: set[str] = set()
    c = {"win_reads": 0, "win_new_files": 0, "win_deliv_edits": 0, "recent_deliv_edits": 0, "win_failed_steps": 0, "edited_deliverable": False}

    for idx, step in enumerate(steps):
        in_win, in_tail = idx >= win_start, idx >= tail_start
        for rp, interval in step["reads"]:
            all_reads[rp] += 1
            c["win_reads"] += int(in_win)
            if rp not in seen_files:
                seen_files.add(rp)
                c["win_new_files"] += int(in_win)
            if _is_substantial_overlap(interval, seen_ranges.get(rp, [])):
                if in_win:
                    win_redundant[rp] += 1
                if in_tail:
                    recent_redundant_files.add(rp)
            seen_ranges.setdefault(rp, []).append(interval)
        for ep in step["edited_paths"]:
            seen_ranges.pop(ep, None)
        if step["edited_deliverable"]:
            c["edited_deliverable"] = True
            c["win_deliv_edits"] += int(in_win)
            c["recent_deliv_edits"] += int(idx >= edit_tail)
        if in_win and step["fail_sigs"]:
            c["win_failed_steps"] += 1
            for sig in step["fail_sigs"]:
                win_fail_steps[sig] += 1
    return _build_loop_stats(steps, all_reads, win_redundant, win_fail_steps, recent_redundant_files, c)


def inspect_current_turn_loop(transcript_path: str | Path) -> dict[str, Any] | None:
    """读取主会话当前轮的工具调用、重叠回读、连续同报错与近期停滞统计。"""
    path = Path(transcript_path)
    if not transcript_path or not path.is_file():
        return None
    found = _find_current_turn_entries(path)
    if found is None:
        return None
    user_offset, user_entry, entries = found
    anchor_src = f"off={user_offset}:step={user_entry.get('step_index')}:{str(user_entry.get('content') or '')[:80]}"
    stats = _analyze_steps(_collect_turn_steps(entries))
    stats["turn_anchor"] = hashlib.sha256(anchor_src.encode("utf-8", errors="replace")).hexdigest()[:16]
    return stats


def _loop_trigger_reason(invocation_num: int, stats: dict[str, Any]) -> str:
    if (
        stats["top_redundant_active"]
        and stats["recent_deliverable_edits"] == 0
        and stats["top_redundant_reads"] >= LOOP_OVERLAP_READ_THRESHOLD
        and (
            stats["top_redundant_reads"] >= LOOP_OVERLAP_HARD_THRESHOLD
            or stats["recent_redundant_ratio"] >= LOOP_OVERLAP_RATIO_THRESHOLD
        )
    ):
        return "redundant_rereads"
    if stats["top_fail_streak"] >= LOOP_FAIL_STREAK_THRESHOLD:
        return "repeated_failure_loop"
    if (
        invocation_num >= LOOP_NO_EDIT_INVOCATIONS
        and stats["total_tool_calls"] >= LOOP_NO_EDIT_TOOL_CALLS
        and not stats["edited_deliverable"]
        and (
            stats["recent_new_files"] <= LOOP_STALL_MAX_NEW_FILES
            or stats["recent_redundant_reads"] >= 3
            or stats["recent_failed_steps"] >= 2
        )
    ):
        return "stalled_no_progress"
    if (
        invocation_num >= LOOP_EXTREME_INVOCATIONS
        and stats["total_tool_calls"] >= LOOP_EXTREME_TOOL_CALLS
        and stats["recent_deliverable_edits"] == 0
    ):
        return "extreme_steps"
    return ""


def _format_loop_reminder(invocation_num: int, stats: dict[str, Any], reason: str) -> tuple[str, str]:
    total_tc = stats["total_tool_calls"]
    if reason == "redundant_rereads" and stats["top_redundant_name"]:
        detail = (
            f"近 {LOOP_WINDOW_STEPS} 步内单文件 `{stats['top_redundant_name']}` "
            f"已有 {stats['top_redundant_reads']} 次重叠行段回读（本轮累计工具调用 {total_tc} 次）"
        )
    elif reason == "repeated_failure_loop":
        detail = (
            f"近 {LOOP_WINDOW_STEPS} 步内连续出现 {stats['top_fail_streak']} 次同类命令失败"
            f"（本轮累计工具调用 {total_tc} 次）"
        )
    else:
        detail = f"已连续执行 {invocation_num} 步模型调用、{total_tc} 次工具调用且近期无新进展"
    sys_msg = (
        f"[Docs Harness 循环熔断提醒] 本轮{detail}，尚未向用户收口。请立刻暂停原地空转："
        "1) 盘点已确认的不变量与首个偏差点；2) 若仍有竞争假设，只选成本最低的 1 个最小判别实验；"
        "3) 若已足以定性或受限于环境，立刻整理已有实证与缺口向用户汇报。"
    )
    user_md = (
        f"> 🛑 **单轮循环熔断提醒**：本轮{detail}，"
        "已提示助手暂停重复空转、盘点已知不变量并尽快收口汇报。"
    )
    return (sys_msg, user_md)


def _evaluate_tool_loop(
    payload: dict[str, Any], invocation_num: int, *,
    state_path: Path | None, diag_log_path: Path | None, started_perf: float,
) -> dict[str, Any]:
    if invocation_num < LOOP_MIN_INVOCATIONS or _is_subagent_payload(payload):
        return {}
    transcript_path = str(payload.get("transcriptPath") or "").strip()
    stats = inspect_current_turn_loop(transcript_path)
    reason = _loop_trigger_reason(invocation_num, stats) if stats else ""
    if not stats or not reason:
        return {}
    conv_id = str(payload.get("conversationId") or transcript_path)
    resolved_state = _resolve_state_path(payload, state_path)
    state = _load_state(resolved_state)
    record = dict(state.get(conv_id) or {})
    loop_rec = record.get("loop") if isinstance(record.get("loop"), dict) else {}
    anchor = stats["turn_anchor"]
    same_turn = loop_rec.get("anchor") == anchor
    count = int(loop_rec.get("count") or 0) if same_turn else 0
    last_inv = int(loop_rec.get("last_inv") or -999) if same_turn else -999
    if count >= LOOP_MAX_REMINDERS_PER_TURN or (invocation_num - last_inv) < LOOP_COOLDOWN_INVOCATIONS:
        return {}
    new_count = count + 1
    record["loop"] = {"anchor": anchor, "count": new_count, "last_inv": invocation_num}
    record["updated_at"] = time.time()
    state[conv_id] = record
    _save_state(resolved_state, state)
    _write_diag_record(diag_log_path, {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "session_hash": hashlib.sha256(conv_id.encode("utf-8", errors="replace")).hexdigest()[:12],
        "turn_anchor": anchor, "invocation_num": invocation_num, "reason": reason,
        "reminder_count": new_count, "total_tool_calls": stats["total_tool_calls"],
        "recent_redundant_reads": stats["recent_redundant_reads"],
        "recent_failed_steps": stats["recent_failed_steps"], "top_fail_streak": stats["top_fail_streak"],
        "edited_deliverable": stats["edited_deliverable"],
        "duration_ms": round((time.perf_counter() - started_perf) * 1000.0, 2),
    })
    sys_msg, user_md = _format_loop_reminder(invocation_num, stats, reason)
    return {"injectSteps": [{"systemMessage": {"systemMessage": sys_msg, "metadata": {"user_markdown": user_md}}}]}


def _evaluate_context_watermark(payload: dict[str, Any], *, state_path: Path | None) -> dict[str, Any]:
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
    notified = {str(x) for x in record.get("notified", []) if isinstance(x, str)}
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
    return {"injectSteps": [{"systemMessage": {"systemMessage": "", "metadata": {"user_markdown": _format_notice(latest_ctx, level)}}}]}


def evaluate_pre_invocation(
    payload: dict[str, Any], *, state_path: Path | None = None, diag_log_path: Path | None = None,
) -> dict[str, Any]:
    """根据 Antigravity PreInvocation stdin 载荷返回 `{}`、水位提示或单轮循环熔断提醒。"""
    started_perf = time.perf_counter()
    if _is_subagent_payload(payload):
        return {}
    invocation_num = int(payload.get("invocationNum") or 0)
    if invocation_num > 0:
        return _evaluate_tool_loop(
            payload, invocation_num, state_path=state_path, diag_log_path=diag_log_path, started_perf=started_perf,
        )
    return _evaluate_context_watermark(payload, state_path=state_path)


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        result = evaluate_pre_invocation(payload, diag_log_path=_default_diag_log_path()) if isinstance(payload, dict) else {}
    except Exception:
        result = {}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
