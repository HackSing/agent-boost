#!/usr/bin/env python3
"""Antigravity 轻量上下文水位 PreInvocation 钩子（0 Token 注入、0 缓存失效）。

仅在主会话每轮用户输入首次调用（invocationNum == 0 且 lastUserInput 非空）时，
读取 transcriptPath 末尾 256 KB 的最新实测上下文 Token（input_tokens + cache_read_tokens）；
首次跨越 200k / 350k 阈值时通过 metadata.user_markdown 向用户渲染 1 行 /compact 提示，
且 systemMessage 置空 ""，不向模型注入任何文本也不破坏提示词缓存；/compact 回落至 120k 以下后自动重置。

任意异常 fail-open 返回 `{}`，绝不阻塞正常对话。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

CONTEXT_WARN_TOKENS = 200_000
CONTEXT_HIGH_TOKENS = 350_000
CONTEXT_RESET_TOKENS = 120_000
HEAD_SCAN_BYTES = 8_192
TAIL_READ_BYTES = 262_144
STATE_FILENAME = ".context_budget_state.json"
STATE_MAX_CONVERSATIONS = 64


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


def evaluate_pre_invocation(
    payload: dict[str, Any],
    *,
    state_path: Path | None = None,
) -> dict[str, Any]:
    """根据 Antigravity PreInvocation stdin 载荷返回 `{}` 或零 Token 界面提示。"""
    if int(payload.get("invocationNum") or 0) != 0:
        return {}
    if not str(payload.get("lastUserInput") or "").strip():
        return {}
    transcript_path = str(payload.get("transcriptPath") or "").strip()
    latest_ctx = read_latest_context_tokens(transcript_path)
    if latest_ctx is None:
        return {}

    conv_id = str(payload.get("conversationId") or transcript_path)
    resolved_state = _resolve_state_path(payload, state_path)
    state = _load_state(resolved_state)
    record = state.get(conv_id) or {}
    notified = set(str(x) for x in record.get("notified", []) if isinstance(x, str))

    if latest_ctx < CONTEXT_RESET_TOKENS:
        if notified:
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

    state[conv_id] = {
        "notified": sorted(notified | set(mark)),
        "updated_at": time.time(),
    }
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
