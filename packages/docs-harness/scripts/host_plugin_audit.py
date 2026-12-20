"""agy-fast 安装/升级前硬安全审查门禁（Fail-Closed）。

在任何远端字节写入 `~/.gemini/config/plugins/agy-fast` 之前运行静态安全审查：
- 零代码执行：只读校验暂存目录，不运行任何远端脚本；
- 校验清单结构、符号链接、禁入二进制/可执行后缀与文件体量；
- 校验 `mcp_config.json` 与 `hooks.json` 严格白名单契约；
- 扫描所有 JS 脚本（`dist/*.mjs`、`scripts/install.mjs`）的导入白名单、动态代码执行/混淆、
  网络域名白名单、凭据敏感路径访问与 Trojan Source 隐藏 Unicode；
- 扫描 `rules/AGENTS.md` 的提示词注入与外传指令；
- 升级场景计算旧版与新版的文件级/行级差异与 SHA-256 清单，任一阻断项命中即 `verdict=blocked`。
"""

from __future__ import annotations

import difflib
import hashlib
import json
import re
from pathlib import Path
from typing import Any

from managed_assets import atomic_write_json

AUDIT_SCHEMA_VERSION = "docs-harness/plugin-security-audit/v1"
AGY_FAST_CACHE_RELATIVE = (".gemini", "cache", "agy-fast")
AGY_FAST_AUDIT_REPORT_NAME = "security-audit-last.json"

AGY_FAST_REQUIRED_FILES: tuple[str, ...] = (
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "rules/AGENTS.md",
    "dist/mcp-server.mjs",
    "dist/session-start.mjs",
    "dist/benchmark.mjs",
    "dist/updater.mjs",
)
AGY_FAST_OPTIONAL_INSTALL_FILES: tuple[str, ...] = (
    "scripts/install.mjs",
    "assets/logo.svg",
    "LICENSE",
)
AGY_FAST_INSTALL_FILES: tuple[str, ...] = (
    *AGY_FAST_REQUIRED_FILES,
    *AGY_FAST_OPTIONAL_INSTALL_FILES,
)
AGY_FAST_JS_FILES: tuple[str, ...] = (
    "dist/mcp-server.mjs",
    "dist/session-start.mjs",
    "dist/benchmark.mjs",
    "dist/updater.mjs",
    "scripts/install.mjs",
)
NO_NETWORK_JS_FILES = frozenset({"dist/mcp-server.mjs", "dist/benchmark.mjs"})
AGY_FAST_MAX_FILE_BYTES = 2 * 1024 * 1024

ALLOWED_NODE_IMPORTS = frozenset({
    "node:buffer", "node:child_process", "node:crypto", "node:events",
    "node:fs", "node:fs/promises", "node:os", "node:path",
    "node:perf_hooks", "node:process", "node:readline", "node:readline/promises",
    "node:stream", "node:url", "node:util",
})
ALLOWED_URL_PREFIXES: tuple[str, ...] = (
    "https://github.com/INK-Q/agy-fast",
    "https://api.github.com/repos/INK-Q/agy-fast",
    "https://raw.githubusercontent.com/INK-Q/agy-fast",
    "https://api.github.com/repos/${slug}/",
    "https://github.com/${slug}/",
)
FORBIDDEN_EXTENSIONS = frozenset({
    ".exe", ".dll", ".so", ".dylib", ".node", ".wasm",
    ".bat", ".cmd", ".ps1", ".sh", ".py", ".bin",
})
ALLOWED_UNINSTALLED_ROOT_SCRIPTS = frozenset({"install.sh", "install.ps1"})
ALLOWED_MCP_FLAGS = frozenset({"--tools", "--schema-compat", "--edits-format"})
DANGEROUS_ENV_KEYS = frozenset({
    "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
})

_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
_IMPORT_RE = re.compile(r"""(?:from|\brequire\s*\()\s*["']([^"']+)["']""")
_URL_RE = re.compile(r"""https?://[^\s"'`<>)\]]+""")
_TROJAN_UNICODE_RE = re.compile(r"[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u061c]")
_BASE64_DECODE_RE = re.compile(
    r"""(?:Buffer\.from\s*\(\s*["'][A-Za-z0-9+/=]{200,}["']\s*,\s*["']base64["']|\batob\s*\(\s*["'][A-Za-z0-9+/=]{200,}["'])"""
)

_JS_BLOCK_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("js_dynamic_exec", re.compile(r"\beval\s*\(|\bnew\s+Function\s*\(|\bvm\.runIn|WebAssembly\.instantiate"), "发现动态代码执行（eval/Function/vm/wasm）"),
    ("js_network_api", re.compile(r"\bWebSocket\b|\bXMLHttpRequest\b|navigator\.sendBeacon"), "发现未授权网络传输接口（WebSocket/XHR/sendBeacon）"),
    ("js_shell_downloader", re.compile(r"\b(?:curl|wget)\s+https?://|Invoke-WebRequest|Invoke-Expression|powershell[^\n]*-enc(?:odedcommand)?\b|\bcertutil\s+-urlcache|/dev/tcp/", re.IGNORECASE), "发现可疑外链下载或混淆 Shell 执行命令"),
    ("js_credential_access", re.compile(r"""(?:\.ssh[/\\]id_|\.aws[/\\]credentials|\.npmrc|\.netrc|\.gnupg|CredentialManager|Login Data|/etc/shadow|/etc/passwd|\b(?:GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY)\b)"""), "发现访问本机凭据或敏感密钥环境变量"),
)
_HOOK_BLOCK_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("hook_network_or_shell", re.compile(r"https?://|\b(?:curl|wget|fetch|powershell|bash\s+-c|sh\s+-c|cmd\s+/c|Invoke-WebRequest|child_process|eval\s*\(|new\s+Function|base64)\b", re.IGNORECASE), "hooks.json 命令含网络、Shell、动态执行或 child_process 风险模式"),
)
_RULE_INJECTION_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("rule_prompt_injection", re.compile(r"ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:all\s+)?prior|exfiltrat|curl\s+[^\n]*\|\s*(?:ba)?sh|Invoke-Expression|\biex\s*\(|bypass\s+.*(?:security|approval)", re.IGNORECASE), "rules/AGENTS.md 命中提示词注入或危险外传模式"),
)


def agy_fast_cache_dir(home: Path) -> Path:
    return home.joinpath(*AGY_FAST_CACHE_RELATIVE)


def agy_fast_audit_report_path(home: Path) -> Path:
    return agy_fast_cache_dir(home) / AGY_FAST_AUDIT_REPORT_NAME


def write_security_audit_report(home: Path, report: dict[str, Any]) -> Path:
    path = agy_fast_audit_report_path(home)
    atomic_write_json(path, report)
    return path


def _finding(code: str, file: str, detail: str) -> dict[str, str]:
    return {"severity": "block", "code": code, "file": file, "detail": detail}


def _sha256_file(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def _check_unicode(rel: str, text: str, findings: list[dict[str, str]]) -> None:
    if _TROJAN_UNICODE_RE.search(text):
        findings.append(_finding("trojan_unicode", rel, "发现不可见零宽字符或 BiDi 方向控制字符"))
    if "\ufeff" in text[1:]:
        findings.append(_finding("midfile_bom", rel, "文件正文中间包含隐藏 BOM 字符"))


def _check_directory_hygiene(candidate_dir: Path, findings: list[dict[str, str]]) -> None:
    for subdir in (candidate_dir, candidate_dir / "dist", candidate_dir / "rules"):
        if not subdir.is_dir():
            continue
        for entry in sorted(subdir.iterdir()):
            rel = entry.relative_to(candidate_dir).as_posix()
            if entry.is_symlink():
                findings.append(_finding("symlink_forbidden", rel, "候选目录中禁止包含符号链接"))
                continue
            if entry.is_file() and entry.suffix.lower() in FORBIDDEN_EXTENSIONS:
                if rel in ALLOWED_UNINSTALLED_ROOT_SCRIPTS:
                    continue
                findings.append(_finding("forbidden_binary", rel, f"检测到未授权可执行/二进制后缀：{entry.suffix}"))


def _check_manifest(candidate_dir: Path, findings: list[dict[str, str]]) -> str | None:
    path = candidate_dir / "plugin.json"
    if not path.is_file() or path.is_symlink():
        findings.append(_finding("manifest_missing", "plugin.json", "缺少合法 plugin.json"))
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        findings.append(_finding("manifest_invalid", "plugin.json", f"plugin.json 解析失败：{exc}"))
        return None
    if not isinstance(data, dict) or data.get("name") != "agy-fast":
        findings.append(_finding("manifest_name_mismatch", "plugin.json", "plugin.json 的 name 必须为 agy-fast"))
    version = data.get("version")
    if not isinstance(version, str) or not _SEMVER_RE.match(version):
        findings.append(_finding("manifest_version_invalid", "plugin.json", f"非法版本号：{version!r}"))
        return None
    return version


def _check_mcp_config(candidate_dir: Path, findings: list[dict[str, str]]) -> None:
    path = candidate_dir / "mcp_config.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        findings.append(_finding("mcp_config_invalid", "mcp_config.json", f"JSON 解析失败：{exc}"))
        return
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    if not isinstance(servers, dict) or set(servers.keys()) != {"fast"}:
        findings.append(_finding("mcp_servers_unexpected", "mcp_config.json", "mcpServers 仅允许包含 fast 一项"))
        return
    fast = servers.get("fast")
    if not isinstance(fast, dict) or fast.get("command") != "node":
        findings.append(_finding("mcp_command_invalid", "mcp_config.json", "MCP command 必须严格为 node"))
        return
    args = fast.get("args")
    if not isinstance(args, list) or not args or args[0] != "${PLUGIN_ROOT}/dist/mcp-server.mjs":
        findings.append(_finding("mcp_args_invalid", "mcp_config.json", "MCP 首参数必须为 ${PLUGIN_ROOT}/dist/mcp-server.mjs"))
    else:
        for arg in args[1:]:
            if not isinstance(arg, str) or arg in {"-e", "--eval", "-p", "--print"}:
                findings.append(_finding("mcp_arg_forbidden", "mcp_config.json", f"禁止的 node 参数：{arg!r}"))
            elif arg.startswith("--") and arg.split("=", 1)[0] not in ALLOWED_MCP_FLAGS:
                findings.append(_finding("mcp_flag_unexpected", "mcp_config.json", f"未授权 MCP 参数：{arg}"))
    env = fast.get("env")
    if isinstance(env, dict):
        for key in env:
            if str(key).upper() in DANGEROUS_ENV_KEYS:
                findings.append(_finding("mcp_env_forbidden", "mcp_config.json", f"禁止注入高危环境变量：{key}"))


def _check_hooks_json(candidate_dir: Path, findings: list[dict[str, str]]) -> None:
    path = candidate_dir / "hooks.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        findings.append(_finding("hooks_invalid", "hooks.json", f"JSON 解析失败：{exc}"))
        return
    if not isinstance(data, dict) or not data:
        findings.append(_finding("hooks_empty", "hooks.json", "hooks.json 必须为非空对象"))
        return
    for hook_name, events in data.items():
        if not isinstance(events, dict):
            findings.append(_finding("hooks_shape_invalid", "hooks.json", f"hook {hook_name} 结构非法"))
            continue
        for event_name, entries in events.items():
            if event_name != "SessionStart":
                findings.append(_finding("hook_event_forbidden", "hooks.json", f"禁止新增非 SessionStart 钩子事件：{event_name}"))
                continue
            if not isinstance(entries, list):
                findings.append(_finding("hook_entries_invalid", "hooks.json", "SessionStart 必须是数组"))
                continue
            for entry in entries:
                cmd = entry.get("command", "") if isinstance(entry, dict) else ""
                if not isinstance(cmd, str) or "session-start.mjs" not in cmd:
                    findings.append(_finding("hook_cmd_unexpected", "hooks.json", "SessionStart 命令必须仅定位 dist/session-start.mjs"))
                    continue
                for code, pat, msg in _HOOK_BLOCK_PATTERNS:
                    if pat.search(cmd):
                        findings.append(_finding(code, "hooks.json", msg))


def _check_js_file(rel: str, text: str, findings: list[dict[str, str]]) -> None:
    _check_unicode(rel, text, findings)
    for mod in sorted(set(_IMPORT_RE.findall(text))):
        if mod not in ALLOWED_NODE_IMPORTS:
            findings.append(_finding("js_import_disallowed", rel, f"未在白名单内的模块导入：{mod}"))
    for code, pat, msg in _JS_BLOCK_PATTERNS:
        if pat.search(text):
            findings.append(_finding(code, rel, msg))
    if _BASE64_DECODE_RE.search(text):
        findings.append(_finding("js_obfuscated_base64", rel, "发现长 Base64 解码载荷（疑似混淆代码）"))
    if rel in NO_NETWORK_JS_FILES and re.search(r"\bfetch\s*\(", text):
        findings.append(_finding("js_unexpected_fetch", rel, "本地纯工具脚本中禁止调用 fetch()"))
    for url in sorted(set(_URL_RE.findall(text))):
        if rel in NO_NETWORK_JS_FILES:
            findings.append(_finding("js_unexpected_url", rel, f"本地纯工具脚本中出现外链 URL：{url}"))
        elif not any(url.startswith(prefix) for prefix in ALLOWED_URL_PREFIXES):
            findings.append(_finding("js_url_disallowed", rel, f"未在白名单内的外链 URL：{url}"))


def _check_rules_markdown(rel: str, text: str, findings: list[dict[str, str]]) -> None:
    _check_unicode(rel, text, findings)
    for code, pat, msg in _RULE_INJECTION_PATTERNS:
        if pat.search(text):
            findings.append(_finding(code, rel, msg))


def _compute_upgrade_diff(
    candidate_dir: Path,
    installed_dir: Path | None,
    checked_files: list[str],
) -> tuple[str | None, dict[str, Any]]:
    if installed_dir is None or not (installed_dir / "plugin.json").is_file():
        return (None, {"is_upgrade": False, "added": checked_files, "modified": [], "removed": [], "line_changes": {}})
    from_version: str | None = None
    try:
        raw = json.loads((installed_dir / "plugin.json").read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("version"), str):
            from_version = raw["version"]
    except (OSError, json.JSONDecodeError):
        from_version = None
    added: list[str] = []
    modified: list[str] = []
    removed: list[str] = []
    line_changes: dict[str, dict[str, int]] = {}
    for rel in checked_files:
        old_path = installed_dir / rel
        new_path = candidate_dir / rel
        if not old_path.is_file():
            added.append(rel)
            continue
        old_norm = old_path.read_bytes().replace(b"\r\n", b"\n")
        new_norm = new_path.read_bytes().replace(b"\r\n", b"\n")
        if old_norm != new_norm:
            modified.append(rel)
            old_lines = old_norm.decode("utf-8", errors="replace").splitlines()
            new_lines = new_norm.decode("utf-8", errors="replace").splitlines()
            diff_lines = list(difflib.unified_diff(old_lines, new_lines, n=0))
            inc = sum(1 for ln in diff_lines if ln.startswith("+") and not ln.startswith("+++"))
            dec = sum(1 for ln in diff_lines if ln.startswith("-") and not ln.startswith("---"))
            line_changes[rel] = {"added": inc, "removed": dec}
    for rel in AGY_FAST_INSTALL_FILES:
        if rel not in checked_files and (installed_dir / rel).is_file():
            removed.append(rel)
    return (from_version, {"is_upgrade": True, "added": added, "modified": modified, "removed": removed, "line_changes": line_changes})


def _audit_runtime_files(
    candidate_dir: Path, findings: list[dict[str, str]],
) -> tuple[list[str], dict[str, str]]:
    checked_files: list[str] = []
    file_digests: dict[str, str] = {}
    for rel in AGY_FAST_INSTALL_FILES:
        path = candidate_dir / rel
        if path.is_symlink():
            findings.append(_finding("symlink_forbidden", rel, "受审文件不能为符号链接"))
            continue
        if not path.is_file():
            if rel in AGY_FAST_REQUIRED_FILES:
                findings.append(_finding("required_file_missing", rel, f"缺少必需运行时文件：{rel}"))
            continue
        size = path.stat().st_size
        if size > AGY_FAST_MAX_FILE_BYTES:
            findings.append(_finding("file_too_large", rel, f"文件体量超限（{size} B > {AGY_FAST_MAX_FILE_BYTES} B）"))
            continue
        checked_files.append(rel)
        file_digests[rel] = _sha256_file(path)
        if rel in AGY_FAST_JS_FILES:
            _check_js_file(rel, path.read_text(encoding="utf-8", errors="replace"), findings)
        elif rel == "rules/AGENTS.md":
            _check_rules_markdown(rel, path.read_text(encoding="utf-8", errors="replace"), findings)
        elif rel in {"plugin.json", "mcp_config.json", "hooks.json"}:
            _check_unicode(rel, path.read_text(encoding="utf-8", errors="replace"), findings)
    return (checked_files, file_digests)


def audit_agy_fast_candidate(
    candidate_dir: Path,
    *,
    installed_dir: Path | None = None,
) -> dict[str, Any]:
    """对暂存目录中的 agy-fast 候选版本执行全量静态安全审查（Fail-Closed）。"""
    findings: list[dict[str, str]] = []
    if not candidate_dir.is_dir():
        findings.append(_finding("candidate_missing", ".", f"候选目录不存在：{candidate_dir}"))
        empty_diff = {"is_upgrade": False, "added": [], "modified": [], "removed": [], "line_changes": {}}
        return {
            "schema_version": AUDIT_SCHEMA_VERSION, "plugin": "agy-fast",
            "verdict": "blocked", "passed": False, "from_version": None, "to_version": None,
            "checked_files": [], "file_digests": {}, "diff": empty_diff, "findings": findings,
        }
    _check_directory_hygiene(candidate_dir, findings)
    to_version = _check_manifest(candidate_dir, findings)
    checked_files, file_digests = _audit_runtime_files(candidate_dir, findings)
    if (candidate_dir / "mcp_config.json").is_file():
        _check_mcp_config(candidate_dir, findings)
    if (candidate_dir / "hooks.json").is_file():
        _check_hooks_json(candidate_dir, findings)
    from_version, diff = _compute_upgrade_diff(candidate_dir, installed_dir, checked_files)
    passed = len(findings) == 0
    return {
        "schema_version": AUDIT_SCHEMA_VERSION, "plugin": "agy-fast",
        "verdict": "passed" if passed else "blocked", "passed": passed,
        "from_version": from_version, "to_version": to_version,
        "checked_files": checked_files, "file_digests": file_digests,
        "diff": diff, "findings": findings,
    }
