"""宿主级防治标 Stop Hook 探测、交互选择与用户级配置写入。

支持六个宿主环境（均写入用户级全局配置，配一次全项目生效）：
- antigravity（~/.gemini/config/hooks.json 与 ~/.gemini/config/rules/docs-harness-*.md）
- claude-code（~/.claude/settings.json）
- codex（~/.codex/hooks.json）
- qoder（~/.qoder-cn/settings.json 或 ~/.qoder/settings.json）
- zcode（~/.zcode/cli/config.json）
- deepseek-harness（~/.dsh/hooks.json + ~/.dsh/cordis.patch.yml）
"""

from __future__ import annotations

import json
import os
import re
import shutil
import shlex
from pathlib import Path
from typing import Any, Callable, Mapping

from host_hook_targets import (
    ANTIGRAVITY_PRE_TOOL_MATCHER,
    CLAUDE_PRE_TOOL_MATCHER,
    CODEX_PRE_TOOL_MATCHER,
    DELIVERY_GATE_SCRIPT_NAME,
    codex_event_handler,
    dsh_plugin_script_path,
    ensure_dsh_plugin_script,
    is_dsh_native_configured,
    patch_dsh_cordis_file,
    sync_codex_hook_trust,
)
from host_plugins import ensure_host_plugins, inspect_host_plugins, planned_host_plugin_paths
from host_rules import install_host_rules, planned_host_rule_paths
from managed_assets import atomic_write_json, atomic_write_text

HOOK_ENTRY_ID = "plan-root-cause-challenge"
HOOK_SCRIPT_NAME = "plan_root_cause_hook.py"
CODEX_DEFAULT_TIMEOUT = 600  # Codex 0.179 hooks/list，省略 timeout 时的有效值
HOOK_MARKER_TOKENS = (HOOK_ENTRY_ID, HOOK_SCRIPT_NAME, "plan_root_cause_stop_hook.py")
HOOK_TIMEOUT_SECONDS = 10
CONTEXT_HOOK_ENTRY_ID = "docs-harness-context-budget"
CONTEXT_HOOK_SCRIPT_NAME = "context_budget_hook.py"
CONTEXT_HOOK_TIMEOUT_SECONDS = 5
HOME_OVERRIDE_ENV = "DOCS_HARNESS_HOST_HOME"

HOST_IDS = ("antigravity", "claude-code", "codex", "qoder", "zcode", "deepseek-harness")
HOST_CHOICES = (*HOST_IDS, "skip")
HOST_LABELS: dict[str, str] = {
    "antigravity": "Antigravity", "claude-code": "Claude Code", "codex": "OpenAI Codex",
    "qoder": "Qoder / Qoder CN", "zcode": "ZCode", "deepseek-harness": "DeepSeek Harness (dsh)",
}
_ACTIVE_ENV_PREFIXES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("antigravity", ("ANTIGRAVITY_", "AGY_")), ("claude-code", ("CLAUDECODE", "CLAUDE_CODE_")),
    ("codex", ("CODEX_",)), ("qoder", ("QODER_", "QODERCN_")),
    ("zcode", ("ZCODE_",)), ("deepseek-harness", ("DSH_",)),
)


class HostHookError(Exception):
    """宿主配置读取或写入失败时抛出，由控制器映射为 HarnessError。"""

    def __init__(self, message: str, *, code: str = "host_hook_config_error") -> None:
        super().__init__(message)
        self.code = code


def resolve_home_dir(
    home_dir: Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> Path:
    if home_dir is not None:
        return Path(home_dir)
    env = os.environ if environ is None else environ
    override = env.get(HOME_OVERRIDE_ENV, "").strip()
    return Path(override) if override else Path.home()


def canonical_hook_script_path(home: Path) -> Path:
    return home / ".docs-harness" / "hooks" / HOOK_SCRIPT_NAME


def canonical_delivery_gate_script_path(home: Path) -> Path:
    return home / ".docs-harness" / "hooks" / DELIVERY_GATE_SCRIPT_NAME


def canonical_context_hook_script_path(home: Path) -> Path:
    return home / ".docs-harness" / "hooks" / CONTEXT_HOOK_SCRIPT_NAME


def _hook_command_parts(
    script_path: Path, *, is_windows: bool | None = None, no_site: bool = False,
) -> tuple[str, list[str]]:
    win = (os.name == "nt") if is_windows is None else is_windows
    target = script_path.as_posix()
    prefix = ["-S"] if no_site else []
    if win:
        return ("python", [*prefix, "-X", "utf8", target])
    return ("python3", [*prefix, target])


def _hook_command_string(
    script_path: Path, *, is_windows: bool | None = None, no_site: bool = False,
) -> str:
    exe, args = _hook_command_parts(script_path, is_windows=is_windows, no_site=no_site)
    quoted = [f'"{arg}"' if " " in arg else arg for arg in args]
    return " ".join([exe, *quoted])


def detect_active_host(environ: Mapping[str, str] | None = None) -> str | None:
    env = os.environ if environ is None else environ
    keys = list(env.keys())
    for host, prefixes in _ACTIVE_ENV_PREFIXES:
        for key in keys:
            if any(key == p or key.startswith(p) for p in prefixes):
                if env.get(key):
                    return host
    return None


def _host_dirs(host: str, home: Path) -> list[Path]:
    mapping = {
        "antigravity": [home / ".gemini" / "config"],
        "claude-code": [home / ".claude"],
        "codex": [home / ".codex"],
        "qoder": [home / ".qoder-cn", home / ".qoder"],
        "zcode": [home / ".zcode"],
        "deepseek-harness": [home / ".dsh"],
    }
    return mapping[host]


def detect_present_hosts(home: Path) -> list[str]:
    return [host for host in HOST_IDS if any(d.is_dir() for d in _host_dirs(host, home))]


def _qoder_config_paths(home: Path) -> list[Path]:
    cn_dir, intl_dir = home / ".qoder-cn", home / ".qoder"
    paths: list[Path] = []
    if cn_dir.is_dir():
        paths.append(cn_dir / "settings.json")
    if intl_dir.is_dir():
        paths.append(intl_dir / "settings.json")
    return paths or [intl_dir / "settings.json"]


def _host_config_paths(host: str, home: Path) -> list[Path]:
    if host == "antigravity":
        return [home / ".gemini" / "config" / "hooks.json"]
    if host == "claude-code":
        return [home / ".claude" / "settings.json"]
    if host == "codex":
        return [home / ".codex" / "hooks.json", home / ".codex" / "config.toml"]
    if host == "qoder":
        return _qoder_config_paths(home)
    if host == "zcode":
        return [home / ".zcode" / "cli" / "config.json"]
    if host == "deepseek-harness":
        return [dsh_plugin_script_path(home), home / ".dsh" / "cordis.patch.yml"]
    raise HostHookError(f"不支持的宿主环境：{host}", code="invalid_host")


def _contains_marker(node: Any) -> bool:
    if isinstance(node, str):
        return any(token in node for token in HOOK_MARKER_TOKENS)
    if isinstance(node, list):
        return any(_contains_marker(item) for item in node)
    if isinstance(node, dict):
        return any(_contains_marker(v) for v in node.values())
    return False


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("JSON 字段重复")
    return obj


def _read_json_object(path: Path, *, strict: bool) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_object)
    except (OSError, ValueError) as exc:
        if strict:
            raise HostHookError(f"宿主配置文件不是有效 JSON，已中止写入以免破坏原有配置：{path}", code="host_hook_invalid_config") from exc
        return {}
    if not isinstance(data, dict):
        if strict:
            raise HostHookError(f"宿主配置文件顶层必须是 JSON 对象：{path}", code="host_hook_invalid_config")
        return {}
    return data


def _is_antigravity_configured(home: Path) -> bool:
    data = _read_json_object(home / ".gemini" / "config" / "hooks.json", strict=False)
    for key, entry in data.items():
        if not isinstance(entry, dict) or entry.get("enabled") is False:
            continue
        stops = entry.get("Stop")
        if not isinstance(stops, list) or not stops:
            continue
        if key == HOOK_ENTRY_ID or _contains_marker(stops):
            return True
    return False


def _is_dsh_configured(home: Path) -> bool:
    if is_dsh_native_configured(home):
        return True
    hooks_data = _read_json_object(home / ".dsh" / "hooks.json", strict=False)
    stops = hooks_data.get("Stop")
    if not (isinstance(stops, list) and _contains_marker(stops)):
        return False
    patch_path = home / ".dsh" / "cordis.patch.yml"
    if not patch_path.is_file():
        return False
    text = patch_path.read_text(encoding="utf-8", errors="replace")
    return "dsh-hooks-claude-code" in text


def is_host_configured(host: str, home: Path) -> bool:
    if host == "antigravity":
        return _is_antigravity_configured(home)
    if host == "deepseek-harness":
        return _is_dsh_configured(home)
    if host == "zcode":
        data = _read_json_object(home / ".zcode" / "cli" / "config.json", strict=False)
        hooks = data.get("hooks")
        if not isinstance(hooks, dict) or hooks.get("enabled") is not True:
            return False
        events = hooks.get("events")
        stops = events.get("Stop") if isinstance(events, dict) else None
        return isinstance(stops, list) and _contains_marker(stops)
    for cfg_path in _host_config_paths(host, home):
        data = _read_json_object(cfg_path, strict=False)
        hooks = data.get("hooks")
        stops = hooks.get("Stop") if isinstance(hooks, dict) else None
        if isinstance(stops, list) and _contains_marker(stops):
            return True
    return False


def _ensure_hook_script(
    source_root: Path, home: Path, script_name: str = HOOK_SCRIPT_NAME,
) -> tuple[Path, bool]:
    source_script = source_root / "scripts" / script_name
    if not source_script.is_file():
        raise HostHookError(f"来源包缺少钩子脚本：{source_script}", code="host_hook_source_missing")
    dest = home / ".docs-harness" / "hooks" / script_name
    source_bytes = source_script.read_bytes()
    if dest.is_file() and dest.read_bytes() == source_bytes:
        return (dest, False)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source_script, dest)
    try:
        dest.chmod(dest.stat().st_mode | 0o111)
    except OSError:
        pass
    return (dest, True)


def _merge_stop_list(existing: Any, entry: dict[str, Any]) -> tuple[list[Any], bool, int]:
    items = list(existing) if isinstance(existing, list) else []
    for idx, item in enumerate(items):
        if _contains_marker(item):
            return (items, False, idx)
    items.append(entry)
    return (items, True, len(items) - 1)


def _write_antigravity_config(
    home: Path, cmd: str | None = None, context_cmd: str | None = None,
) -> tuple[list[str], list[str]]:
    path = home / ".gemini" / "config" / "hooks.json"
    data = _read_json_object(path, strict=True)
    modified = False
    existing_stop = data.get(HOOK_ENTRY_ID)
    if cmd and not (isinstance(existing_stop, dict) and existing_stop.get("enabled") is False):
        handler = {"type": "command", "command": cmd, "timeout": HOOK_TIMEOUT_SECONDS}
        desired_stop = {
            "enabled": True,
            "Stop": [handler],
            "PreToolUse": [{"matcher": ANTIGRAVITY_PRE_TOOL_MATCHER, "hooks": [handler]}],
        }
        if data.get(HOOK_ENTRY_ID) != desired_stop:
            data[HOOK_ENTRY_ID] = desired_stop
            modified = True
    if context_cmd:
        existing_ctx = data.get(CONTEXT_HOOK_ENTRY_ID)
        if not (isinstance(existing_ctx, dict) and existing_ctx.get("enabled") is False):
            desired_ctx = {"enabled": True, "PreInvocation": [{"type": "command", "command": context_cmd, "timeout": CONTEXT_HOOK_TIMEOUT_SECONDS}]}
            if existing_ctx != desired_ctx:
                data[CONTEXT_HOOK_ENTRY_ID] = desired_ctx
                modified = True
    if not modified:
        return ([str(path)], [])
    atomic_write_json(path, data)
    return ([str(path)], [str(path)])


def _read_hook_settings(path: Path, *, zcode: bool = False) -> dict[str, Any]:
    data = _read_json_object(path, strict=True)
    events = data
    for field in (("hooks", "events") if zcode else ("hooks",)):
        events = events.get(field, {})
        if not isinstance(events, dict):
            raise HostHookError(f"配置字段 {field} 必须是对象：{path}", code="host_hook_invalid_config")
    for ev in ("Stop", "PreToolUse"):
        if not isinstance(events.get(ev, []), list):
            raise HostHookError(f"配置字段 {ev} 必须是数组：{path}", code="host_hook_invalid_config")
    return data


def _write_claude_family_config(
    paths: list[Path],
    cmd: str,
    *,
    include_matcher: bool,
    pre_tool_matcher: str | None = None,
) -> tuple[list[str], list[str]]:
    handler = {"type": "command", "command": cmd, "timeout": HOOK_TIMEOUT_SECONDS}
    stop_entry: dict[str, Any] = {"matcher": "", "hooks": [handler]} if include_matcher else {"hooks": [handler]}
    changed: list[str] = []
    for path in paths:
        data = _read_hook_settings(path)
        hooks_obj = data.setdefault("hooks", {})
        merged, updated, _ = _merge_stop_list(hooks_obj.get("Stop"), stop_entry)
        if updated:
            hooks_obj["Stop"] = merged
        if pre_tool_matcher is not None:
            pre_entry = {"matcher": pre_tool_matcher, "hooks": [handler]}
            pre_merged, pre_updated, _ = _merge_stop_list(hooks_obj.get("PreToolUse"), pre_entry)
            if pre_updated:
                hooks_obj["PreToolUse"] = pre_merged
                updated = True
        if updated:
            data["hooks"] = hooks_obj
            atomic_write_json(path, data)
            changed.append(str(path))
    return ([str(p) for p in paths], changed)


def _codex_stop(groups: Any, cmd: str) -> tuple[int, int, dict[str, Any]]:
    i, j, handler, _ = codex_event_handler(
        groups, cmd, event_name="Stop", expected_matcher="",
        default_timeout=CODEX_DEFAULT_TIMEOUT, hook_timeout=HOOK_TIMEOUT_SECONDS, contains_marker=_contains_marker,
    )
    return (i, j, handler)


def _codex_pre_tool(groups: Any, cmd: str) -> tuple[int, int, dict[str, Any], str | None]:
    return codex_event_handler(
        groups, cmd, event_name="PreToolUse", expected_matcher=CODEX_PRE_TOOL_MATCHER,
        default_timeout=CODEX_DEFAULT_TIMEOUT, hook_timeout=HOOK_TIMEOUT_SECONDS, contains_marker=_contains_marker,
    )


def _write_codex_config(
    home: Path, cmd: str, *, is_windows: bool | None = None, preview: bool = False,
) -> tuple[list[str], list[str]]:
    hooks_path = home / ".codex" / "hooks.json"
    changed: list[str] = []
    try:
        for path in (hooks_path, hooks_path.with_name("config.toml")):
            if path.is_symlink() or (path.exists() and not path.is_file()):
                raise ValueError(f"非常规配置文件 {path}")
        data = _read_json_object(hooks_path, strict=True)
        hooks = data.setdefault("hooks", {})
        if not isinstance(hooks, dict):
            raise ValueError("hooks 必须是对象")
        stop_groups = hooks.setdefault("Stop", [])
        si, sj, shandler, smatcher = codex_event_handler(
            stop_groups, cmd, event_name="Stop", expected_matcher="",
            default_timeout=CODEX_DEFAULT_TIMEOUT, hook_timeout=HOOK_TIMEOUT_SECONDS, contains_marker=_contains_marker,
        )
        pre_groups = hooks.setdefault("PreToolUse", [])
        pi, pj, phandler, pmatcher = _codex_pre_tool(pre_groups, cmd)
        hooks_modified = False
        if si == len(stop_groups):
            stop_groups.append({"matcher": "", "hooks": [shandler]})
            hooks_modified = True
        if pi == len(pre_groups):
            pre_groups.append({"matcher": CODEX_PRE_TOOL_MATCHER, "hooks": [phandler]})
            hooks_modified = True
        if hooks_modified and not preview:
            atomic_write_json(hooks_path, data)
            changed.append(str(hooks_path))
        toml_path, stop_trust = sync_codex_hook_trust(
            home, hooks_path, "stop", si, sj, shandler["command"], timeout=shandler.get("timeout", CODEX_DEFAULT_TIMEOUT),
            status_message=shandler.get("statusMessage"), matcher=smatcher, is_windows=is_windows, preview=preview,
        )
        _, pre_trust = sync_codex_hook_trust(
            home, hooks_path, "pre_tool_use", pi, pj, phandler["command"], timeout=phandler.get("timeout", CODEX_DEFAULT_TIMEOUT),
            status_message=phandler.get("statusMessage"), matcher=pmatcher, is_windows=is_windows, preview=preview,
        )
    except (ValueError, OSError) as exc:
        raise HostHookError(f"无法安全配置 Codex：{exc}", code="host_hook_invalid_config") from exc
    if stop_trust or pre_trust:
        changed.append(toml_path)
    return ([str(hooks_path), toml_path], changed)


def _write_zcode_config(home: Path, script_path: Path) -> tuple[list[str], list[str]]:
    path = home / ".zcode" / "cli" / "config.json"
    data = _read_hook_settings(path, zcode=True)
    exe, args = _hook_command_parts(script_path)
    entry = {"hooks": [{"type": "command", "command": exe, "args": args}]}
    hooks = data.setdefault("hooks", {})
    events = hooks.setdefault("events", {})
    merged, updated, _ = _merge_stop_list(events.get("Stop"), entry)
    need_enable = hooks.get("enabled") is not True
    if not updated and not need_enable:
        return ([str(path)], [])
    hooks["enabled"] = True
    events["Stop"] = merged
    hooks["events"] = events
    data["hooks"] = hooks
    atomic_write_json(path, data)
    return ([str(path)], [str(path)])


def _write_dsh_config(source_root: Path, home: Path, hook_script: Path) -> tuple[list[str], list[str]]:
    try:
        plugin_path, plugin_changed = ensure_dsh_plugin_script(source_root, home)
    except FileNotFoundError as exc:
        raise HostHookError(str(exc), code="host_hook_source_missing") from exc
    patch_path = home / ".dsh" / "cordis.patch.yml"
    patch_changed = patch_dsh_cordis_file(patch_path, hook_script)
    changed: list[str] = []
    if plugin_changed:
        changed.append(str(plugin_path))
    if patch_changed:
        changed.append(str(patch_path))
    return ([str(plugin_path), str(patch_path)], changed)


def _host_notes(host: str, home: Path) -> list[str]:
    notes: list[str] = []
    if host == "codex":
        toml_path = home / ".codex" / "config.toml"
        if toml_path.is_file():
            raw = toml_path.read_text(encoding="utf-8", errors="replace")
            if re.search(r"(?m)^\s*hooks\s*=\s*false\b", raw):
                notes.append(f"检测到 {toml_path} 中 hooks = false，请改为 hooks = true 后生效。")
        notes.append("已检查 Codex Stop 钩子，保留已有禁用状态。新开会话后可检查启用和信任状态。")
    elif host == "deepseek-harness":
        notes.append(
            "已通过原生 Cordis 插件注册到 ~/.dsh/cordis.patch.yml（零外部依赖、直接读取当前轮会话状态），"
            "重启 dsh 或新开会话后生效。"
        )
    elif host == "antigravity":
        notes.append(
            "已同步 Antigravity 全局规则到 ~/.gemini/config/rules/（仅 Windows 写入桌面启动避坑规则），"
            "新开会话后与 Stop Hook 一并生效；单条消息带「不用反证」可临时跳过钩子。"
        )
    else:
        notes.append("新开会话后生效；单条消息带「不用反证」可临时跳过。")
    return notes


def _checked_hook_command(host: str, home: Path, is_windows: bool | None) -> str:
    script_path = canonical_hook_script_path(home)
    cmd = _hook_command_string(script_path, is_windows=is_windows)
    if host == "codex":
        win = os.name == "nt" if is_windows is None else is_windows
        if win:
            if re.search(r'[&|<>^%!"$;\x00-\x1f`()]', script_path.as_posix()):
                raise HostHookError("无法安全引用 Windows 命令路径", code="host_hook_invalid_config")
        else:
            cmd = shlex.join(["python3", script_path.as_posix()])
        _write_codex_config(home, cmd, is_windows=is_windows, preview=True)
    else:
        for path in _host_config_paths(host, home):
            if path.exists() and not path.is_file():
                raise HostHookError(f"宿主配置路径不是文件：{path}", code="host_hook_invalid_config")
            if host == "deepseek-harness":
                if path.name == "cordis.patch.yml" and path.is_file():
                    try:
                        path.read_text(encoding="utf-8")
                    except (OSError, UnicodeError) as exc:
                        raise HostHookError(f"无法读取 DSH 配置：{path}", code="host_hook_invalid_config") from exc
            elif host == "antigravity":
                _read_json_object(path, strict=True)
            else:
                _read_hook_settings(path, zcode=host == "zcode")
    return cmd


def install_host_hook(
    host: str, source_root: Path, *,
    home_dir: Path | None = None, environ: Mapping[str, str] | None = None,
    is_windows: bool | None = None,
    plugin_runner: Callable[..., Any] | None = None,
    plugin_which: Callable[[str], str | None] | None = None,
) -> dict[str, Any]:
    """为用户级宿主环境写入统一的防治标 Stop Hook 脚本、配置、宿主规则（幂等），不修改插件。"""
    if host not in HOST_IDS:
        raise HostHookError(
            f"不支持的宿主环境：{host}（可选：{', '.join(HOST_CHOICES)}）", code="invalid_host",
        )
    home = resolve_home_dir(home_dir, environ)
    cmd = _checked_hook_command(host, home, is_windows)
    script_path, script_changed = _ensure_hook_script(source_root, home)
    gate_script, gate_changed = _ensure_hook_script(source_root, home, DELIVERY_GATE_SCRIPT_NAME)
    extra_changed: list[str] = [str(gate_script)] if gate_changed else []
    if host == "antigravity":
        ctx_script, ctx_changed = _ensure_hook_script(source_root, home, CONTEXT_HOOK_SCRIPT_NAME)
        if ctx_changed:
            extra_changed.append(str(ctx_script))
        ctx_cmd = _hook_command_string(ctx_script, is_windows=is_windows, no_site=True)
        cfg_paths, cfg_changed = _write_antigravity_config(home, cmd, ctx_cmd)
    elif host == "claude-code":
        cfg_paths, cfg_changed = _write_claude_family_config(
            _host_config_paths(host, home), cmd, include_matcher=False, pre_tool_matcher=CLAUDE_PRE_TOOL_MATCHER,
        )
    elif host == "codex":
        cfg_paths, cfg_changed = _write_codex_config(home, cmd, is_windows=is_windows)
    elif host == "qoder":
        cfg_paths, cfg_changed = _write_claude_family_config(_host_config_paths(host, home), cmd, include_matcher=False)
    elif host == "zcode":
        cfg_paths, cfg_changed = _write_zcode_config(home, script_path)
    else:
        cfg_paths, cfg_changed = _write_dsh_config(source_root, home, script_path)

    rule_notes: list[str] = []
    rule_paths, rules_changed = install_host_rules(host, home, is_windows=is_windows, notes=rule_notes)
    plugin_res = ensure_host_plugins(host, home, environ=environ, runner=plugin_runner, which=plugin_which)
    plugins = {"agy_fast": plugin_res} if host == "antigravity" else {}
    changed = (
        ([str(script_path)] if script_changed else [])
        + extra_changed + cfg_changed + rules_changed + list(plugin_res.get("changed", []))
    )
    return {
        "status": "configured", "scope": "user", "host": host, "label": HOST_LABELS[host],
        "script_path": str(script_path), "config_paths": cfg_paths, "rule_paths": rule_paths,
        "plugins": plugins, "changed": changed,
        "notes": _host_notes(host, home) + rule_notes + list(plugin_res.get("notes", [])),
    }


def inspect_host_hooks(
    *, home_dir: Path | None = None, environ: Mapping[str, str] | None = None,
    selected_host: str | None = None, is_windows: bool | None = None,
) -> dict[str, Any]:
    """只读探测当前机器已检测到的宿主、防治标 Stop Hook 与配套插件安装状态。"""
    home = resolve_home_dir(home_dir, environ)
    detected = detect_present_hosts(home)
    configured = [host for host in HOST_IDS if is_host_configured(host, home)]
    active = detect_active_host(environ)
    missing = (not configured) or (active is not None and active not in configured)
    result: dict[str, Any] = {
        "status": "missing" if missing else "already_configured", "scope": "user",
        "configured_hosts": configured, "detected_hosts": detected, "active_host_hint": active,
        "available_hosts": list(HOST_CHOICES), "selected_host": selected_host,
    }
    if "antigravity" in configured or "antigravity" in detected or selected_host == "antigravity" or active == "antigravity":
        result["plugins"] = inspect_host_plugins("antigravity", home)
    if selected_host in HOST_IDS:
        extra_scripts = [str(canonical_delivery_gate_script_path(home))]
        if selected_host == "antigravity":
            extra_scripts.append(str(canonical_context_hook_script_path(home)))
        result["planned_files"] = [
            str(canonical_hook_script_path(home)),
            *extra_scripts,
            *(str(p) for p in _host_config_paths(selected_host, home)),
            *(str(p) for p in planned_host_rule_paths(selected_host, home, is_windows=is_windows)),
            *(str(p) for p in planned_host_plugin_paths(selected_host, home, environ=environ)),
        ]
    return result


def prompt_host_selection(
    detected_hosts: list[str],
    active_host: str | None,
    *,
    input_fn: Callable[[str], str] = input,
    output_fn: Callable[[str], Any] = print,
) -> str:
    """在交互终端让用户选择当前宿主环境，返回 HOST_CHOICES 中的枚举值。"""
    output_fn("")
    output_fn("未检测到用户级「防治标 Stop Hook」，请选择当前宿主环境进行配置：")
    for idx, host in enumerate(HOST_IDS, start=1):
        tags: list[str] = []
        if host == active_host:
            tags.append("当前环境")
        if host in detected_hosts:
            tags.append("已检测到目录")
        suffix = f"（{'，'.join(tags)}）" if tags else ""
        output_fn(f"  {idx}) {HOST_LABELS[host]} [{host}]{suffix}")
    skip_idx = len(HOST_IDS) + 1
    output_fn(f"  {skip_idx}) 跳过（暂不配置） [skip]")
    while True:
        try:
            raw = input_fn(f"请输入编号 (1-{skip_idx}) 或环境名 [默认 {skip_idx} 跳过]: ").strip()
        except (EOFError, KeyboardInterrupt):
            return "skip"
        if not raw:
            return "skip"
        if raw in HOST_CHOICES:
            return raw
        if raw.isdigit():
            num = int(raw)
            if 1 <= num <= len(HOST_IDS):
                return HOST_IDS[num - 1]
            if num == skip_idx:
                return "skip"
        output_fn(f"无效选择：{raw}，请输入 1-{skip_idx} 或 {', '.join(HOST_CHOICES)}。")


def add_host_argument(project_parser: Any) -> None:
    """为 project 子命令注册 --host 参数。"""
    project_parser.add_argument("--host", choices=HOST_CHOICES, help="默认只安装项目文件。显式选择宿主才写用户级 Stop Hook 和规则，不安装或刷新插件（skip 跳过宿主）")


def reconcile_project_host_hook(
    args: Any, target: Path, source_root: Path, *, apply: bool, interactive: bool, error_type: type[Exception],
) -> dict[str, Any]:
    """project init/upgrade 入口包装：将 HostHookError 映射为控制器错误类型。"""
    try:
        if not apply and getattr(args, "host", None) in HOST_IDS:
            _checked_hook_command(args.host, resolve_home_dir(), None)
        return reconcile_host_hook(
            action=args.action, target=target, source_root=source_root, apply=apply,
            selected_host=getattr(args, "host", None), as_json=bool(getattr(args, "json", False)), interactive=interactive,
        )
    except HostHookError as exc:
        if not apply:
            raise error_type(str(exc), code="host_preflight_failed") from exc
        raise error_type(str(exc), code=exc.code) from exc


def _install_and_refresh(
    host: str, source_root: Path, *, home_dir: Path | None, environ: Mapping[str, str] | None,
    is_windows: bool | None, plugin_runner: Callable[..., Any] | None = None, plugin_which: Callable[[str], str | None] | None = None,
) -> dict[str, Any]:
    installed = install_host_hook(
        host, source_root, home_dir=home_dir, environ=environ, is_windows=is_windows,
        plugin_runner=plugin_runner, plugin_which=plugin_which,
    )
    refreshed = inspect_host_hooks(home_dir=home_dir, environ=environ, selected_host=host, is_windows=is_windows)
    return {**refreshed, **installed}


def reconcile_host_hook(
    *, action: str, target: Path, source_root: Path, apply: bool, selected_host: str | None,
    as_json: bool, interactive: bool, home_dir: Path | None = None, environ: Mapping[str, str] | None = None,
    is_windows: bool | None = None, input_fn: Callable[[str], str] = input, output_fn: Callable[[str], Any] = print,
    plugin_runner: Callable[..., Any] | None = None, plugin_which: Callable[[str], str | None] | None = None,
) -> dict[str, Any]:
    """协调 project init/upgrade 中的宿主 Stop Hook、受管全局规则与配套插件同步。"""
    info = inspect_host_hooks(home_dir=home_dir, environ=environ, selected_host=selected_host, is_windows=is_windows)
    if not apply:
        return info
    if selected_host == "skip":
        return {**info, "status": "skipped", "selected_host": "skip"}
    if selected_host is not None:
        return _install_and_refresh(
            selected_host, source_root, home_dir=home_dir, environ=environ,
            is_windows=is_windows, plugin_runner=plugin_runner, plugin_which=plugin_which,
        )
    if info["status"] == "already_configured":
        return {**info, "script_updated": False, "rules_updated": [], "plugins_updated": []}
    if interactive and not as_json:
        chosen = prompt_host_selection(info["detected_hosts"], info["active_host_hint"], input_fn=input_fn, output_fn=output_fn)
        if chosen == "skip":
            return {**info, "status": "skipped", "selected_host": "skip"}
        return _install_and_refresh(
            chosen, source_root, home_dir=home_dir, environ=environ,
            is_windows=is_windows, plugin_runner=plugin_runner, plugin_which=plugin_which,
        )
    choices_str = "|".join(HOST_CHOICES)
    return {
        **info, "status": "needs_host_selection",
        "next_action": (
            "项目操作不修改用户配置。如需安装宿主钩子，可选运行："
            f"python3 scripts/harness.py project {action} --target \"{target}\" --apply --host <{choices_str}> --json"
        ),
    }
