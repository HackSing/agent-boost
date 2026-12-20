"""Codex 信任哈希同步与 DeepSeek Harness 原生 Stop 插件配置辅助。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

from managed_assets import atomic_write_text

DSH_PLUGIN_ENTRY_ID = "docs-harness-stop-hook"
DSH_PLUGIN_SOURCE_NAME = "dsh_root_cause_plugin.mjs"
DSH_PLUGIN_REL_NAME = "./docs-harness/stop-hook-plugin.mjs"
DSH_PLUGIN_TIMEOUT_MS = 10_000
DELIVERY_GATE_SCRIPT_NAME = "plan_delivery_gate.py"
CODEX_PRE_TOOL_MATCHER = "Bash|exec_command|shell|shell_command|exec"
CLAUDE_PRE_TOOL_MATCHER = "Bash"
ANTIGRAVITY_PRE_TOOL_MATCHER = "run_command"


def codex_event_handler(
    groups: Any, cmd: str, *, event_name: str, expected_matcher: str,
    default_timeout: int, hook_timeout: int, contains_marker: Any,
) -> tuple[int, int, dict[str, Any], str | None]:
    """校验或准备 Codex Stop/PreToolUse 受管处理器，返回 (group_idx, handler_idx, handler, hash_matcher)。"""
    if not isinstance(groups, list):
        raise ValueError(f"{event_name} 必须是数组")
    found = None
    for i, group in enumerate(groups):
        if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
            raise ValueError(f"{event_name} 组缺少 hooks 数组")
        for j, handler in enumerate(group["hooks"]):
            if not isinstance(handler, dict) or not isinstance(handler.get("type"), str):
                raise ValueError(f"无效 {event_name} handler")
            actual = handler.get("command")
            if handler["type"] == "command" and (not isinstance(actual, str) or not actual.strip()):
                raise ValueError(f"缺少 {event_name} 命令")
            if not isinstance(actual, str) or not contains_marker(actual):
                continue
            allowed = {cmd}
            if cmd.startswith("python3 '") and re.fullmatch(r"[\w ./:-]+", cmd[9:-1]):
                allowed.add(f'python3 "{cmd[9:-1]}"')
            if found or actual not in allowed or handler["type"] != "command":
                raise ValueError(f"重复或非标准的 Docs Harness {event_name} 命令，无法安全授权")
            if set(group) - {"hooks", "matcher"} or group.get("matcher", "") != expected_matcher:
                raise ValueError(f"无法验证 {event_name} matcher 或组属性")
            if set(handler) - {"type", "command", "timeout", "statusMessage", "async"}:
                raise ValueError(f"无法验证 {event_name} 命令属性")
            if handler.get("async", False) is not False or not isinstance(handler.get("statusMessage", ""), str):
                raise ValueError(f"无法验证 {event_name} 异步或状态配置")
            timeout = handler.get("timeout", default_timeout)
            if type(timeout) is not int or timeout <= 0:
                raise ValueError(f"无法验证 {event_name} 超时配置")
            hash_matcher = None if event_name == "Stop" else group.get("matcher")
            found = (i, j, handler, hash_matcher)
    if found:
        return found
    entry = {"type": "command", "command": cmd, "timeout": hook_timeout}
    return len(groups), 0, entry, (None if event_name == "Stop" else expected_matcher)


def dsh_plugin_script_path(home: Path) -> Path:
    return home / ".dsh" / "docs-harness" / "stop-hook-plugin.mjs"


def codex_command_hook_hash(
    event_label: str,
    command: str,
    *,
    timeout: int = 10,
    status_message: str | None = None,
    matcher: str | None = None,
) -> str:
    """按 Codex `version_for_toml` 规范计算命令钩子信任哈希（sha256:...）。"""
    hook_obj: dict[str, Any] = {
        "async": False,
        "command": command,
        "timeout": int(timeout),
        "type": "command",
    }
    if status_message is not None:
        hook_obj["statusMessage"] = status_message
    identity: dict[str, Any] = {"event_name": event_label, "hooks": [hook_obj]}
    if matcher is not None:
        identity["matcher"] = matcher
    serialized = json.dumps(
        identity, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
    ).encode("utf-8")
    return "sha256:" + hashlib.sha256(serialized).hexdigest()


def _codex_state_keys(
    hooks_path: Path, event_label: str, group_index: int, handler_index: int, *, is_windows: bool,
) -> list[str]:
    suffix = f":{event_label}:{group_index}:{handler_index}"
    if not is_windows:
        return [hooks_path.as_posix() + suffix]
    posix_path = hooks_path.as_posix()
    win_path = str(hooks_path).replace("/", "\\")
    keys = [win_path + suffix]
    if posix_path != win_path:
        keys.append(posix_path + suffix)
    return keys


# 3.9/3.10 仅接受一行可判定的 TOML 子集，不尝试修补未知语法。
_TOML_STRING = r"""(?:'[^']*'|"(?:[^"\\]|\\["\\btnfr])*")"""
_TOML_KEY = rf"(?:[A-Za-z0-9_-]+|{_TOML_STRING})"
_TABLE = re.compile(rf"(\[\[?)[ \t]*({_TOML_KEY}(?:[ \t]*\.[ \t]*{_TOML_KEY})*)[ \t]*(\]\]?)[ \t]*(?:#.*)?")
_FIELD = re.compile(rf"({_TOML_KEY})[ \t]*=[ \t]*({_TOML_STRING}|true|false|-?(?:0|[1-9][0-9]*))[ \t]*(?:#.*)?")


def _toml_name(token: str) -> str:
    if token.startswith('"'):
        return json.loads(token)
    return token[1:-1] if token.startswith("'") else token


def _simple_config(content: str) -> dict[str, Any]:
    """仅在可完整校验时合并简单表、单项表数组和标量。"""
    root: dict[str, Any] = {}
    table = root
    defined = set()
    for number, line in enumerate(content.replace("\r\n", "\n").split("\n"), 1):
        if re.search(r"[\x00-\x08\x0a-\x1f\x7f]", line):
            raise ValueError(f"TOML 第 {number} 行含非法控制字符")
        line = line.strip(" \t")
        if not line or line.startswith("#"):
            continue
        header = _TABLE.fullmatch(line)
        if header and len(header[1]) == len(header[3]):
            names = tuple(_toml_name(m[0]) for m in re.finditer(_TOML_KEY, header[2]))
            if names in defined:
                raise ValueError(f"TOML 第 {number} 行重复表或多项表数组")
            defined.add(names)
            table = root
            for key in names[:-1]:
                table = table.setdefault(key, {})
                if not isinstance(table, dict):
                    raise ValueError(f"TOML 第 {number} 行表路径冲突")
            last = names[-1]
            if header[1] == "[[":
                if last in table:
                    raise ValueError(f"TOML 第 {number} 行表数组冲突")
                table[last] = [{}]
                table = table[last][0]
            else:
                table = table.setdefault(last, {})
                if not isinstance(table, dict):
                    raise ValueError(f"TOML 第 {number} 行表名冲突")
            continue
        field = _FIELD.fullmatch(line)
        if not field:
            raise ValueError(f"TOML 第 {number} 行超出可安全处理的简单表和标量范围")
        key = _toml_name(field[1])
        if key in table:
            raise ValueError(f"TOML 第 {number} 行重复键")
        raw = field[2]
        value = _toml_name(raw) if raw[0] in ("'", '"') else json.loads(raw)
        if type(value) is int and not -(2**63) <= value < 2**63:
            raise ValueError(f"TOML 第 {number} 行整数超出范围")
        table[key] = value
    return root


def _parse_config(content: str) -> dict[str, Any]:
    if sys.version_info >= (3, 11):
        import tomllib
        return tomllib.loads(content)
    try:
        return _simple_config(content)
    except ValueError as exc:
        raise ValueError(
            f"{exc}。Python 3.9/3.10 仅支持简单 Codex 配置。可用 --host skip 仅处理项目，"
            "复杂配置可使用已有的 Python 3.11+ 标准库 tomllib。"
        ) from exc


def _upsert_toml_hook_state(content: str, key: str, trusted_hash: str) -> tuple[str, bool]:
    # 将候选修改重新解析，只有整份文档仅改变目标字段时才允许落盘。
    expected = _parse_config(content)
    hooks = expected.setdefault("hooks", {})
    if not isinstance(hooks, dict) or not isinstance(hooks.setdefault("state", {}), dict):
        raise ValueError("hooks.state 必须是表")
    states = hooks["state"]
    newline = "\r\n" if "\r\n" in content else "\n"
    quoted = json.dumps(key, ensure_ascii=False)
    if key not in states:
        states[key] = {"enabled": True, "trusted_hash": trusted_hash}
        sep = "" if not content or content.endswith("\n") else newline
        block = f'[hooks.state.{quoted}]\nenabled = true\ntrusted_hash = "{trusted_hash}"\n'
        candidate = content + sep + block.replace("\n", newline)
        if _parse_config(candidate) == expected:
            return candidate, True
        raise ValueError("无法安全追加 hooks.state")
    state = states[key]
    if not isinstance(state, dict) or not isinstance(state.get("enabled", True), bool):
        raise ValueError("异常的 Codex Hook 状态")
    if not isinstance(state.get("trusted_hash", ""), str):
        raise ValueError("异常的 trusted_hash")
    if state.get("enabled") is False or state.get("trusted_hash") == trusted_hash:
        return content, False
    old = state.get("trusted_hash")
    missing = old is None
    state["trusted_hash"] = trusted_hash
    if missing:
        names = f"{re.escape(quoted)}|'{re.escape(key)}'"
        pattern = rf"(?m)^[ \t]*\[[ \t]*hooks[ \t]*\.[ \t]*state[ \t]*\.[ \t]*(?:{names})[ \t]*\][^\n]*\n?"
    else:
        pattern = r"""(?m)^[ \t]*(?:trusted_hash|'trusted_hash'|"trusted_hash")[ \t]*=[ \t]*(['"])([^'"\r\n]*)\1[ \t]*(?:#[^\r\n]*)?\r?$"""
    for match in re.finditer(pattern, content):
        if missing:
            start = end = match.end()
            prefix = "" if match[0].endswith("\n") else newline
            replacement = f'{prefix}trusted_hash = "{trusted_hash}"{newline}'
        else:
            if match[2] != old:
                continue
            start, end = match.span(2)
            replacement = trusted_hash
        candidate = content[:start] + replacement + content[end:]
        if _parse_config(candidate) == expected:
            return candidate, True
    raise ValueError("不支持或无法唯一定位的 Codex 信任项，已保留原配置")


def sync_codex_hook_trust(
    home: Path,
    hooks_path: Path,
    event_label: str,
    group_index: int,
    handler_index: int,
    command: str,
    *,
    timeout: int = 10,
    is_windows: bool | None = None,
    status_message: str | None = None,
    matcher: str | None = None,
    preview: bool = False,
) -> tuple[str, bool]:
    """将 Codex 钩子信任哈希幂等写入 `~/.codex/config.toml` 的 `[hooks.state.*]`。"""
    win = (os.name == "nt") if is_windows is None else is_windows
    config_path = home / ".codex" / "config.toml"
    existing = config_path.read_bytes().decode("utf-8") if config_path.is_file() else ""
    digest = codex_command_hook_hash(
        event_label, command, timeout=timeout, status_message=status_message, matcher=matcher,
    )
    updated = existing
    changed = False
    keys = _codex_state_keys(hooks_path, event_label, group_index, handler_index, is_windows=win)
    if len(keys) > 1:
        config = _parse_config(existing)
        hooks = config.get("hooks", {})
        states = hooks.get("state", {}) if isinstance(hooks, dict) else None
        if not isinstance(states, dict):
            raise ValueError("hooks.state 必须是表")
        if any(isinstance(states.get(k), dict) and states[k].get("enabled") is False for k in keys):
            return str(config_path), False
    for key in keys:
        updated, did = _upsert_toml_hook_state(updated, key, digest)
        changed = changed or did
    if changed and not preview:
        atomic_write_text(config_path, updated)
    return (str(config_path), changed)


def ensure_dsh_plugin_script(source_root: Path, home: Path) -> tuple[Path, bool]:
    """幂等复制 DSH 原生 Stop Hook 插件到 `~/.dsh/docs-harness/stop-hook-plugin.mjs`。"""
    source = source_root / "scripts" / DSH_PLUGIN_SOURCE_NAME
    if not source.is_file():
        raise FileNotFoundError(f"来源包缺少 DSH 插件脚本：{source}")
    dest = dsh_plugin_script_path(home)
    data = source.read_bytes()
    if dest.is_file() and dest.read_bytes() == data:
        return (dest, False)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, dest)
    return (dest, True)


def _dsh_insert_row(hook_script: Path, timeout_ms: int = DSH_PLUGIN_TIMEOUT_MS) -> dict[str, Any]:
    return {
        "insert": [{
            "id": DSH_PLUGIN_ENTRY_ID,
            "name": DSH_PLUGIN_REL_NAME,
            "config": {"hookScript": hook_script.as_posix(), "timeoutMs": int(timeout_ms)},
        }],
    }


def _extract_non_comment_body(text: str) -> str:
    return re.sub(r"(?m)^\s*#.*$", "", text).strip()


def patch_dsh_cordis_file(
    patch_path: Path,
    hook_script: Path,
    *,
    timeout_ms: int = DSH_PLUGIN_TIMEOUT_MS,
) -> bool:
    """按 DSH `insert` 补丁数组规范安全注册原生 Stop 插件（兼容 JSON-flow 与块级 YAML）。"""
    existing = patch_path.read_text(encoding="utf-8") if patch_path.is_file() else ""
    if DSH_PLUGIN_ENTRY_ID in existing and DSH_PLUGIN_REL_NAME in existing:
        return False

    row = _dsh_insert_row(hook_script, timeout_ms)
    body = _extract_non_comment_body(existing)
    if not body or body == "[]":
        header = "# 用户层 loader patch 覆盖（顶层必须是 YAML 数组；空数组表示无覆盖）\n"
        atomic_write_text(patch_path, header + json.dumps([row], ensure_ascii=False, separators=(",", ":")) + "\n")
        return True

    if body.startswith("[") and body.endswith("]"):
        close_idx = existing.rfind("]")
        prefix = existing[:close_idx].rstrip()
        suffix = existing[close_idx:]
        row_json = json.dumps(row, ensure_ascii=False, separators=(",", ":"))
        sep = "" if prefix.endswith("[") else ","
        atomic_write_text(patch_path, f"{prefix}{sep}{row_json}{suffix}")
        return True

    sep = "" if existing.endswith("\n") else "\n"
    block = (
        "- insert:\n"
        f"    - id: {DSH_PLUGIN_ENTRY_ID}\n"
        f"      name: '{DSH_PLUGIN_REL_NAME}'\n"
        "      config:\n"
        f"        hookScript: '{hook_script.as_posix()}'\n"
        f"        timeoutMs: {int(timeout_ms)}\n"
    )
    atomic_write_text(patch_path, existing + sep + block)
    return True


def is_dsh_native_configured(home: Path) -> bool:
    patch_path = home / ".dsh" / "cordis.patch.yml"
    if not patch_path.is_file() or not dsh_plugin_script_path(home).is_file():
        return False
    text = patch_path.read_text(encoding="utf-8", errors="replace")
    return DSH_PLUGIN_ENTRY_ID in text and DSH_PLUGIN_REL_NAME in text
