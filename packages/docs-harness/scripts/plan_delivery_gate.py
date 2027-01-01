#!/usr/bin/env python3
"""方案产物确定性识别、内容 SHA-256 复核凭证、交付前门禁与 Orca 主对话分流。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any, Sequence
from urllib.parse import unquote

ATTESTATION_ENV = "DOCS_HARNESS_PLAN_ATTESTATION_FILE"
PRE_TOOL_LOG_ENV = "DOCS_HARNESS_PRE_TOOL_LOG"
DIAG_LOG_ENV = "DOCS_HARNESS_HOOK_LOG"
DIAG_LOG_MAX_BYTES = 262_144
ATTESTATION_TTL_SECONDS = 7 * 24 * 3600
ATTESTATION_MAX_ENTRIES = 256
PENDING_TTL_SECONDS = 1800
PENDING_MAX_ENTRIES = 128

EXCLUDED_PLAN_BASENAMES = frozenset({
    "readme.md", "changelog.md", "todo.md", "index.md", "codemap.md", "license.md", "contributing.md",
})
_NON_CODE_DRAFT_RE = re.compile(r"(^|/)\.docs-harness/(inputs|tasks|reports)/", re.I)
_NON_PLAN_ARTIFACT_RE = re.compile(
    r"(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot|review[_-]?spec)", re.I,
)
_NON_CODE_DOC_EXT_RE = re.compile(r"\.(?:md|markdown|txt|html?|svg|png|jpe?g|webp|pdf)$", re.I)
_NON_CODE_ARTIFACT_DIR_RE = re.compile(
    r"(?:^|/)(?:\.docs-harness/(?:inputs|tasks|reports|views|runtime)/"
    r"|\.gemini/antigravity/brain/"
    r"|brain/[^/]+/(?:scratch|\.system_generated|\.user_uploaded)/"
    r"|\.(?:claude|codex|dsh)/"
    r"|docs/(?:knowledge|acceptance|adr|runtime-verification|plans/archive)/"
    r"|docs/.*\.(?:md|txt|rst|adoc)$)",
    re.I,
)
_EXCLUDED_PLAN_PREFIX_RE = re.compile(r"(^|/)(tests?|__tests__|fixtures|testdata|mocks|examples|node_modules|\.git)/", re.I)
_PLAN_SUFFIX_RE = re.compile(
    r"(?:^|/)((?:docs/|\.docs-harness/)?plans/(?!archive/)[^/]+(?:/[^/]+)*\.(?:md|json)"
    r"|brain/[^/]+/(?:[^/]*[_.-])?plan(?:[_.-][^/]*)?\.md|implementation_plan\.md)$", re.I,
)
_INLINE_PLAN_PATH_RE = re.compile(
    r"""(?<![A-Za-z0-9_])((?:file://)?(?:[A-Za-z]:)?(?:[^\s"'`<>|;()\[\]{}]*[\\/])?(?:docs[\\/]plans[\\/]|\.docs-harness[\\/]plans[\\/]|plans[\\/])[^\s"'`<>|;()\[\]{},，。；：！？]+\.(?:md|json)|(?:file://)?(?:[A-Za-z]:)?(?:[^\s"'`<>|;()\[\]{}]*[\\/])?implementation_plan\.md)""",
    re.I,
)
_PATCH_FILE_RE = re.compile(r"(?m)^(?:\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+|\*\*\*\s+Move\s+to:\s+|\+\+\+\s+(?:b/)?)(.+?)\s*$")
_HARNESS_PLAN_WRITE_RE = re.compile(r"""harness\.py["']?\s+plan\s+(?:create|amend)\b""", re.I)
_HARNESS_VAR_PLAN_WRITE_RE = re.compile(r"""\$(?:\{[^}\s]+\}|[A-Za-z_]\w*)\s+plan\s+(?:create|amend)\b""", re.I)
_PYTHON_BIN_RE = re.compile(r"^(?:python[\d.]*|py)(?:\.exe)?$", re.I)
_PYTHON_VALUE_FLAGS = frozenset({"-X", "-W", "--check-hash-based-pycs"})
_PS_VAR_RE = re.compile(
    r"^\$(?:\{((?:(?:env|script|local|global|private):)?[A-Za-z_]\w*)\}|((?:(?:env|script|local|global|private):)?[A-Za-z_]\w*))$", re.I,
)
_PS_GET_CMD_RE = re.compile(
    r"^\$?\(\s*Get-Command\s+(?:-Name\s+)?(python[\d.]*|py)(?:\.exe)?(?:\s+[^)]*)?\)\.(?:Source|Path|Definition)$", re.I,
)
_SHELL_TOK_RE = re.compile(
    r"""@'[ \t]*\n(?:[\s\S]*?\n)?'@|@"[ \t]*\n(?:[\s\S]*?\n)?"@|(?:^|(?<=[\s;&|({]))#[^\n]*|&&|\|\||(?:[$@])?\(|[;|\n){}]|(?:\\|`)[ \t]*\n|<<<|<<-?|(?:&|[0-9*])?>>?&[0-9-]+|(?:&|[0-9*])?>>?\|?|"(?:\\["\\]|`["`$]|[^"\\`]|\\(?![\\"])|`(?![`"$]))*"|'[^']*'|[ \t\r]+|(?:\$\{[^}\s]+\}|@\{[^{}]*\}|\{[^{}\s'"]+,[^{}\s'"]*\}|\\['"]|`['";|&`(){}]|\$(?![({])|@(?![({])|[^\s;&|"'`\\<>(){}$@]+|\\(?!['"]))+|[\\`"'><]""",
    re.M,
)
_CONTROL_PREFIX_WORDS = frozenset({
    "if", "then", "elif", "elseif", "else", "do", "while", "until",
    "try", "finally", "!", "time", "nohup", "command",
})
_CMD_GROUP_PREFIX_WORDS = frozenset({"then", "else", "do", "try", "finally", "!"})
_FD_REDIRECT_RE = re.compile(r"^(?:&|[0-9*])?>>?&[0-9-]+$")
_FILE_REDIRECT_RE = re.compile(r"^(?:&|[0-9*])?>>?\|?$")
_DQ_UNESCAPE_RE = re.compile(r'`(["`$])|(?<!^)\\(["\\])')
_SCRIPT_WRITER_BIN_RE = re.compile(r"^(?:python[\d.]*|py|node|perl|ruby)(?:\.exe)?$", re.I)
_PS_CONTENT_VALUE_FLAGS = frozenset({"-encoding", "-value", "-delimiter", "-stream", "-width", "-newline", "-itemtype"})
_SCRIPT_WRITE_HINT_RE = re.compile(
    r"""(?:\bwrite_text\s*\(|\bwrite_bytes\s*\(|\bwritelines\s*\(|\bwriteFile(?:Sync)?\s*\(|\bcreateWriteStream\s*\(|\bfs\.write|\bshutil\.copy|\bos\.replace|\bopen\s*\([^)]*['"][wax+r]*[wax+]['"]|\bmode\s*=\s*['"][wax+])""",
    re.I,
)
_ORCA_BIN_RE = re.compile(r"^orca(?:-(?:dev|ide|cli))?(?:\.exe|\.cmd)?$", re.I)
_SHELL_WRAPPER_RE = re.compile(r"^(?:(?:ba|z|da|a)?sh|pwsh|powershell)(?:\.exe)?$", re.I)
_ORCA_DISPATCH_CMD_RE = re.compile(
    r"\borca(?:-(?:dev|ide|cli))?\s+(?:orchestration\s+(?:worker-start|send\b(?=.*--to\b))|worktree\s+create\b|bot\s+work\b)", re.I,
)
_ABS_DIR_RE = re.compile(
    r"""(?:file:///([A-Za-z]:[^\s"'`<>|;()\[\]{},，。；：！？]*)|file://(/(?!/)[^\s"'`<>|;()\[\]{},，。；：！？]*)|(?<![:/A-Za-z0-9_\\])(/(?!/|\\)[^\s"'`<>|;()\[\]{},，。；：！？]+)|(?<![A-Za-z0-9_])([A-Za-z]:[\\/][^\s"'`<>|;()\[\]{},，。；：！？]*))"""
)


def _is_unc_path(path_str: str) -> bool:
    return str(path_str or "").replace("\\", "/").startswith("//")


def _safe_is_dir(path: Path) -> bool:
    if _is_unc_path(str(path)):
        return False
    try:
        return path.is_dir()
    except (OSError, ValueError):
        return False


def _safe_is_file(path: Path) -> bool:
    if _is_unc_path(str(path)):
        return False
    try:
        return path.is_file()
    except (OSError, ValueError):
        return False


def _norm(path_str: str) -> str:
    raw = str(path_str or "").strip().strip("`\"'")
    stripped = raw[7:] if raw.lower().startswith("file://") else raw
    if re.match(r"^/[A-Za-z]:[\\/]", stripped):
        stripped = stripped[1:]
    return stripped.split("#", 1)[0].split("?", 1)[0].replace("\\", "/")


def is_plan_artifact_path(path_str: str) -> bool:
    norm = _norm(path_str)
    if not norm or norm.rsplit("/", 1)[-1].lower() in EXCLUDED_PLAN_BASENAMES or _NON_CODE_DRAFT_RE.search(norm):
        return False
    m = _PLAN_SUFFIX_RE.search(norm)
    if not m or _EXCLUDED_PLAN_PREFIX_RE.search(norm[: m.start()] + "/"):
        return False
    return not ("brain/" in m.group(1).lower() and _NON_PLAN_ARTIFACT_RE.search(norm.rsplit("/", 1)[-1]))


def _is_outside_workspace(norm: str, session_paths: Sequence[str]) -> bool:
    if not session_paths or not norm or _is_unc_path(norm):
        return False
    cand = Path(norm)
    if not cand.is_absolute():
        return False
    roots = [Path(r) for r in session_paths if isinstance(r, str) and r.strip() and not _is_unc_path(r)]
    if not roots:
        return False
    try:
        cand_resolved = cand.resolve(strict=False)
        for root in roots:
            root_resolved = root.resolve(strict=False)
            if hasattr(cand_resolved, "is_relative_to"):
                if cand_resolved.is_relative_to(root_resolved):
                    return False
            else:
                try:
                    cand_resolved.relative_to(root_resolved)
                    return False
                except ValueError:
                    continue
        return True
    except (OSError, ValueError):
        return False


def is_non_code_doc_path(path_str: str, session_paths: Sequence[str] = ()) -> bool:
    """草稿、脑目录、治理文档、设计原型产物或工作区外路径，不视为业务代码改动。"""
    norm = _norm(path_str)
    if not norm or is_plan_artifact_path(norm):
        return False
    base = norm.rsplit("/", 1)[-1]
    if base.lower() in EXCLUDED_PLAN_BASENAMES or _NON_CODE_ARTIFACT_DIR_RE.search(norm):
        return True
    if _NON_PLAN_ARTIFACT_RE.search(base) and _NON_CODE_DOC_EXT_RE.search(base):
        return True
    return _is_outside_workspace(norm, session_paths)


def relative_plan_suffix(path_str: str) -> str:
    m = _PLAN_SUFFIX_RE.search(_norm(path_str))
    return m.group(1).lstrip("/") if m else ""


def extract_plan_paths_from_text(text: str) -> list[str]:
    found: list[str] = []
    for m in _INLINE_PLAN_PATH_RE.finditer(text or ""):
        raw = _norm(m.group(1).rstrip(".,;:!?)]}"))
        if is_plan_artifact_path(raw) and raw not in found:
            found.append(raw)
    return found


def extract_patch_paths(patch_text: str) -> list[str]:
    paths: list[str] = []
    for m in _PATCH_FILE_RE.finditer(patch_text or ""):
        item = m.group(1).strip().strip("\"'")
        if item and item != "/dev/null" and item not in paths:
            paths.append(item)
    return paths


def _basename(path_str: str) -> str:
    return path_str.replace("\\", "/").rsplit("/", 1)[-1]


def _has_harness_plan_write(cmd: str) -> bool:
    return bool(
        _HARNESS_PLAN_WRITE_RE.search(cmd)
        or ("harness.py" in cmd.lower() and _HARNESS_VAR_PLAN_WRITE_RE.search(cmd))
    )


def _ps_var_key(token: str) -> str | None:
    match = _PS_VAR_RE.match(token)
    return "$" + (match.group(1) or match.group(2)).lower() if match else None


def _extract_inline_script(tokens: list[str], heredocs: list[str]) -> str:
    base = _basename(tokens[0]).lower()
    if not _SCRIPT_WRITER_BIN_RE.fullmatch(base):
        return ""
    is_py = bool(_PYTHON_BIN_RE.fullmatch(base))
    parts: list[str] = []
    i, saw_script_file = 1, False
    while i < len(tokens):
        tok = tokens[i]
        if tok == "--":
            saw_script_file = saw_script_file or (i + 1 < len(tokens) and tokens[i + 1] != "-")
            break
        if is_py and tok in ("-c", "-m"):
            if tok == "-c" and i + 1 < len(tokens):
                parts.append(tokens[i + 1])
            return "\n".join(parts)
        if not is_py and tok in ("-e", "-E", "-p", "--eval", "--print") and i + 1 < len(tokens):
            parts.append(tokens[i + 1])
            i += 2
            continue
        if not is_py and tok.startswith(("--eval=", "--print=")):
            parts.append(tok.split("=", 1)[1])
            i += 1
            continue
        if tok == "-":
            break
        if tok.startswith("-"):
            i += 2 if tok in _PYTHON_VALUE_FLAGS else 1
            continue
        saw_script_file = True
        break
    if heredocs and not saw_script_file:
        parts.extend(heredocs)
    return "\n".join(parts)


def _segment_command_writes(tokens: list[str]) -> list[str]:
    if len(tokens) < 2:
        return []
    base = _basename(tokens[0]).lower()
    base = base[:-4] if base.endswith(".exe") else base
    args, targets = tokens[1:], []
    if base == "tee":
        after_dd = False
        for tok in args:
            if not after_dd and tok == "--":
                after_dd = True
            elif after_dd or (tok != "-" and not tok.startswith("-")):
                targets.append(tok)
    elif base in ("cp", "mv"):
        target_dir = _flag_value(args, "-t", "--target-directory")
        if target_dir:
            targets.append(target_dir)
        else:
            pos, after_dd, skip = [], False, False
            for tok in args:
                if skip:
                    skip = False
                elif not after_dd and tok == "--":
                    after_dd = True
                elif not after_dd and tok in ("-t", "--target-directory", "-S", "--suffix"):
                    skip = True
                elif not after_dd and tok.startswith("-") and tok != "-":
                    continue
                else:
                    pos.append(tok)
            if len(pos) >= 2:
                targets.append(pos[-1])
    elif base == "sed":
        flags = args[:args.index("--")] if "--" in args else args
        if any(t.startswith(("-i", "--in-place")) for t in flags):
            skip, after_dd = False, False
            for tok in args:
                if skip:
                    skip = False
                elif not after_dd and tok == "--":
                    after_dd = True
                elif not after_dd and tok in ("-e", "-f", "--expression", "--file"):
                    skip = True
                elif after_dd or not tok.startswith("-"):
                    targets.append(tok)
    elif base == "perl":
        has_i, skip, after_dd = False, False, False
        for tok in args:
            if skip:
                skip = False
            elif not after_dd and tok == "--":
                after_dd = True
            elif not after_dd and tok in ("-e", "-E", "-I", "-M", "-m"):
                skip = True
            elif not after_dd and tok.startswith("-") and tok != "-":
                if tok.startswith("-i") or (not tok.startswith("--") and "i" in tok[1:]):
                    has_i = True
            else:
                targets.append(tok)
        if not has_i:
            targets.clear()
    elif base in ("set-content", "add-content", "out-file"):
        explicit, skip = "", False
        for idx, tok in enumerate(args):
            low = tok.lower()
            if low in ("-path", "-literalpath", "-filepath") and idx + 1 < len(args):
                explicit = args[idx + 1]
                break
            if low.startswith(("-path:", "-literalpath:", "-filepath:", "-path=", "-literalpath=", "-filepath=")):
                explicit = re.split(r"[:=]", tok, maxsplit=1)[1]
                break
        if explicit:
            targets.append(explicit)
        else:
            for tok in args:
                if skip:
                    skip = False
                elif tok.lower() in _PS_CONTENT_VALUE_FLAGS:
                    skip = True
                elif not tok.startswith("-"):
                    targets.append(tok)
                    break
    return [n for t in targets if is_plan_artifact_path(n := _norm(t))]


def _harness_plan_call(tokens: list[str]) -> list[str] | None:
    if not tokens:
        return None
    if _PYTHON_BIN_RE.fullmatch(_basename(tokens[0])):
        tokens = tokens[1:]
        while tokens and tokens[0].startswith("-"):
            if tokens[0] in ("-c", "-m"):
                return None
            tokens = tokens[2:] if tokens[0] in _PYTHON_VALUE_FLAGS else tokens[1:]
    if len(tokens) >= 3 and _basename(tokens[0]).lower() == "harness.py" and tokens[1:3] in (["plan", "create"], ["plan", "amend"]):
        return tokens
    return None


def extract_shell_plan_writes(cmd: str) -> tuple[bool, list[str], list[str]]:
    if not cmd or not isinstance(cmd, str):
        return (False, [], [])
    has_harness = _has_harness_plan_write(cmd)
    has_plan_call, written, read_only = False, [], []
    for tokens, redirects, heredocs in _split_shell_records(cmd):
        call = _harness_plan_call(tokens) if has_harness else None
        if call is not None:
            if not {"--dry-run", "--help", "-h"}.intersection(call):
                has_plan_call = True
                for path in _named_plan_paths([call]):
                    if path not in written:
                        written.append(path)
            continue
        for target in redirects:
            cand = _norm(target)
            if is_plan_artifact_path(cand) and cand not in written:
                written.append(cand)
        if not tokens:
            continue
        for path in _segment_command_writes(tokens):
            if path not in written:
                written.append(path)
        code = _extract_inline_script(tokens, heredocs)
        if code and _SCRIPT_WRITE_HINT_RE.search(code):
            for path in extract_plan_paths_from_text(code):
                if path not in written:
                    written.append(path)
        if not has_harness:
            for tok in tokens:
                for path in extract_plan_paths_from_text(tok):
                    if path not in written and path not in read_only:
                        read_only.append(path)
    if written or has_plan_call:
        return (True, written, [])
    return (False, [], read_only)


def _decode_shell_token(raw: str) -> tuple[str, bool]:
    if raw.startswith("@'") and raw.endswith("'@"):
        return (raw[raw.index("\n") + 1:-2], True)
    if raw.startswith('@"') and raw.endswith('"@'):
        return (raw[raw.index("\n") + 1:-2], True)
    if raw[0] == "'" and len(raw) >= 2 and raw[-1] == "'":
        return (raw[1:-1], True)
    if raw[0] == '"' and len(raw) >= 2 and raw[-1] == '"':
        # Keep single backslashes ("C:\Users\foo") and leading UNC "\\host".
        return (_DQ_UNESCAPE_RE.sub(lambda m: m.group(1) or m.group(2), raw[1:-1]), True)
    return (re.sub(r"""\\(['"])|`(['";|&`])""", lambda m: m.group(1) or m.group(2), raw), False)


def _consume_heredocs(text: str, pos: int, pending: list[tuple[list[str], str, bool]]) -> int:
    for target, delim, strip_tabs in pending:
        body: list[str] = []
        while pos < len(text):
            nl = text.find("\n", pos)
            end = len(text) if nl == -1 else nl
            line = text[pos:end]
            pos = len(text) if nl == -1 else nl + 1
            if (line.lstrip("\t") if strip_tabs else line) == delim:
                break
            body.append(line)
        target.append("\n".join(body))
    pending.clear()
    return pos


def _flush_scan_buf(
    buf: list[str], mode: str, strip_tabs: bool, tokens: list[str],
    redirects: list[str], heredocs: list[str], pending_heredocs: list[tuple[list[str], str, bool]],
) -> str:
    if not buf:
        return mode
    val = "".join(buf)
    buf.clear()
    if mode == "redirect":
        redirects.append(val)
    elif mode == "heredoc":
        delim = val[1:] if val.startswith("\\") else val
        if delim and not delim.isdigit():
            pending_heredocs.append((heredocs, delim, strip_tabs))
    else:
        tokens.append(val)
    return ""


def _can_open_subshell(raw: str, tokens: list[str], buf: list[str], mode: str) -> bool:
    is_lhs = len(buf) == 1 and buf[0].endswith("=") and buf[0][:-1].isidentifier()
    only_prefix = all(
        t.lower() in _CMD_GROUP_PREFIX_WORDS
        or (not t.startswith("-") and "=" in t and t.split("=", 1)[0].isidentifier())
        for t in tokens
    )
    return only_prefix and ((not buf and not mode) or (raw != "(" and is_lhs))


def _scan_shell_records(cmd: str) -> list[tuple[list[str], list[str], list[str]]]:
    text = (cmd or "").replace("\r\n", "\n")
    records: list[tuple[list[str], list[str], list[str]]] = []
    tokens, redirects, heredocs, buf = [], [], [], []
    pending_heredocs: list[tuple[list[str], str, bool]] = []
    mode, strip_tabs, pos, subshell_depth, expr_paren = "", False, 0, 0, 0

    def flush_buf() -> None:
        nonlocal mode
        mode = _flush_scan_buf(buf, mode, strip_tabs, tokens, redirects, heredocs, pending_heredocs)

    def flush_seg() -> None:
        nonlocal tokens, redirects, heredocs, mode, expr_paren
        flush_buf()
        mode, expr_paren = "", 0
        if tokens or redirects or heredocs:
            records.append((tokens, redirects, heredocs))
            tokens, redirects, heredocs = [], [], []

    while pos < len(text):
        match = _SHELL_TOK_RE.match(text, pos)
        if match is None:
            pos += 1
            continue
        raw, pos = match.group(0), match.end()
        if raw.startswith("#") and not buf:
            continue
        if raw in ("&&", "||", ";", "|", "\n", "{", "}"):
            flush_seg()
            if raw == "\n" and pending_heredocs:
                pos = _consume_heredocs(text, pos, pending_heredocs)
            continue
        if raw in ("(", "$(", "@("):
            if _can_open_subshell(raw, tokens, buf, mode):
                buf.clear()
                subshell_depth += 1
            else:
                expr_paren += 1
                buf.append(raw)
            continue
        if raw == ")":
            if expr_paren > 0:
                expr_paren -= 1
                buf.append(")")
            elif subshell_depth > 0:
                subshell_depth -= 1
                flush_seg()
            else:
                buf.append(")")
            continue
        if raw[0] in (" ", "\t", "\r") or raw.endswith("\n") and not (raw.startswith(("@'", '@"'))):
            flush_buf()
            continue
        if raw in ("<<<", "<<", "<<-"):
            flush_buf()
            mode, strip_tabs = ("" if raw == "<<<" else "heredoc"), raw.endswith("-")
            continue
        if _FD_REDIRECT_RE.fullmatch(raw) or _FILE_REDIRECT_RE.fullmatch(raw):
            if buf and (raw[0].isdigit() or raw[0] == "*"):
                buf.append(raw[0])
                raw = raw[1:]
            flush_buf()
            mode = "redirect" if _FILE_REDIRECT_RE.fullmatch(raw) else mode
            continue
        buf.append(_decode_shell_token(raw)[0])
    flush_seg()
    return records


def _scan_shell_segments(cmd: str) -> list[list[str]]:
    return [tokens for tokens, _, _ in _scan_shell_records(cmd) if tokens]


def _unwrap_rhs_command(rhs: list[str]) -> list[str]:
    out = list(rhs)
    for prefix in ("$(", "@(", "("):
        if out and out[0].startswith(prefix) and out[-1].endswith(")"):
            out[0] = out[0][len(prefix):]
            out[-1] = out[-1][:-1]
            out = [t for t in out if t]
            break
    return out


def _resolve_ps_assignment(tokens: list[str], ps_vars: dict[str, str]) -> list[str] | None:
    head = tokens[0]
    if "=" in head:
        left, right = head.split("=", 1)
        key = None if right.startswith("=") else _ps_var_key(left)
        rhs = ([right] if right else []) + tokens[1:]
    elif len(tokens) >= 2 and tokens[1].startswith("=") and not tokens[1].startswith("=="):
        key = _ps_var_key(head)
        rhs = ([tokens[1][1:]] if tokens[1][1:] else []) + tokens[2:]
    else:
        return None
    if key is None:
        return None
    if len(rhs) == 1:
        val_key = _ps_var_key(rhs[0])
        ps_vars[key] = ps_vars.get(val_key, rhs[0]) if val_key else rhs[0]
        return []
    if (match := _PS_GET_CMD_RE.fullmatch(" ".join(rhs))):
        ps_vars[key] = match.group(1)
        return []
    ps_vars.pop(key, None)
    return _unwrap_rhs_command(rhs)


def _strip_shell_prefixes(tokens: list[str]) -> list[str]:
    i = 0
    while True:
        prev = i
        while i < len(tokens) - 1 and tokens[i].lower() in _CONTROL_PREFIX_WORDS:
            i += 1
        while i < len(tokens) and "=" in tokens[i] and not tokens[i].startswith("-") and tokens[i].split("=", 1)[0].isidentifier():
            i += 1
        if i < len(tokens) and tokens[i] == "env":
            i += 1
            while i < len(tokens) and (tokens[i].startswith("-") or "=" in tokens[i]):
                i += 1
        if i == prev:
            break
    tokens = tokens[i:]
    if not tokens:
        return []
    if tokens[0] == "&":
        return tokens[1:]
    return [tokens[0][1:], *tokens[1:]] if tokens[0].startswith("&") and len(tokens[0]) > 1 else tokens


def _unwrap_shell_command(tokens: list[str]) -> str | None:
    base = _basename(tokens[0])
    if len(tokens) < 3 or not _SHELL_WRAPPER_RE.fullmatch(base):
        return None
    is_ps = base.lower().startswith(("pwsh", "powershell"))
    for j in range(1, len(tokens) - 1):
        flag = tokens[j].lower()
        if (flag in ("-c", "-command")) if is_ps else (tokens[j].startswith("-") and not tokens[j].startswith("--") and "c" in tokens[j][1:]):
            return tokens[j + 1]
    return None


def _split_shell_records(cmd: str) -> list[tuple[list[str], list[str], list[str]]]:
    records, queue = [], [cmd or ""]
    for _ in range(4):
        if not queue:
            break
        ps_vars: dict[str, str] = {}
        for tokens, redirects, heredocs in _scan_shell_records(queue.pop(0)):
            if tokens:
                tokens = _strip_shell_prefixes(tokens)
                assigned = _resolve_ps_assignment(tokens, ps_vars) if tokens else None
                if assigned is not None:
                    if not assigned:
                        if redirects or heredocs:
                            records.append(([], redirects, heredocs))
                        continue
                    tokens = _strip_shell_prefixes(assigned)
            if ps_vars:
                tokens = [ps_vars.get(k, t) if (k := _ps_var_key(t)) else t for t in tokens]
                redirects = [ps_vars.get(k, r) if (k := _ps_var_key(r)) else r for r in redirects]
            if not tokens and not redirects and not heredocs:
                continue
            if tokens and (inner := _unwrap_shell_command(tokens)) is not None:
                queue.append(inner)
                if redirects or heredocs:
                    records.append(([], redirects, heredocs))
                continue
            records.append((tokens, redirects, heredocs))
    return records


def _split_shell_segments(cmd: str) -> list[list[str]]:
    return [tokens for tokens, _, _ in _split_shell_records(cmd) if tokens]


def _flag_value(tokens: list[str], *flags: str) -> str:
    for idx, tok in enumerate(tokens):
        for flag in flags:
            if tok == flag and idx + 1 < len(tokens):
                return tokens[idx + 1]
            if tok.startswith(flag + "="):
                return tok.split("=", 1)[1]
    return ""


def plan_invocations(cmd: str) -> list[list[str]]:
    """Recognize executable Harness writes, excluding help, dry runs and mentions."""
    if not _has_harness_plan_write(cmd):
        return []
    calls = []
    for tokens in _split_shell_segments(cmd):
        call = _harness_plan_call(tokens)
        if call is not None and not {"--dry-run", "--help", "-h"}.intersection(call):
            calls.append(call)
    return calls


def _named_plan_paths(calls: list[list[str]], cwd: str = "") -> list[str]:
    paths = []
    for call in calls:
        path = _norm(_flag_value(call, "--output" if call[2] == "create" else "--plan"))
        target = _norm(_flag_value(call, "--target") or ".")
        if is_plan_artifact_path(path) and not _is_unc_path(path) and not _is_unc_path(target) and "$" not in path:
            paths.append(str(Path(cwd) / target / path) if cwd else path)
    return paths


# The CLI can print plain key/value lines or JSON. Pipelines can truncate
# the JSON after its header, so read complete fields, independent of order.
_RESULT_TOKEN_RE = re.compile(
    r'(?m)(?:^|[,{])\s*"?(status|plan_ref|document_ref)"?\s*:\s*'
    r'(?:"((?:[^"\\]|\\.)*)"|([^",\r\n}]+))'
    r'|"(?:[^"\\]|\\.)*"'
    r'|([{}])'
)
_KNOWN_HARNESS_STATUSES = frozenset({
    "frozen", "amended", "dry_run_valid", "dry_run_invalid", "error",
})


def _append_receipt_paths(calls: list[list[str]], cwd: str, status: str, plan: str, doc: str, paths: list[str]) -> None:
    action = {"frozen": "create", "amended": "amend"}.get(status)
    call = next((c for c in calls if c[2] == action), None)
    if call is None:
        return
    calls.remove(call)
    target = _norm(_flag_value(call, "--target") or ".")
    if _is_unc_path(target) or not plan.endswith(".json") or doc != plan[:-5] + ".md":
        return
    if not all(is_plan_artifact_path(p) and not Path(p).anchor and ".." not in Path(p).parts for p in (plan, doc)):
        return
    if cwd:
        root = Path(cwd) / target
        if root.is_absolute():
            paths.extend(str(root / p) for p in (plan, doc))
    else:
        base = Path(target)
        paths.extend((base / p).as_posix() if target not in ("", ".") else p for p in (plan, doc))


def completed_plan_paths(invocations: list[list[str]], cwd: str, output: str) -> list[str]:
    """Bind each CLI result to its invocation's target, never the chat workspace."""
    calls = invocations.copy()
    cwd = _norm(unquote(cwd) if cwd.startswith("file:") else cwd)
    if _is_unc_path(cwd):
        return []
    if not output.strip():
        return _named_plan_paths(calls, cwd)
    paths: list[str] = []
    fields: dict[str, str] = {}
    depth, saw_status = 0, False
    for m in _RESULT_TOKEN_RE.finditer(output):
        key, quoted, plain, brace = m.group(1), m.group(2), m.group(3), m.group(4)
        if brace:
            if brace == "{":
                if depth == 0:
                    fields.clear()
                depth += 1
            else:
                depth = max(0, depth - 1)
                if depth == 0:
                    fields.clear()
            continue
        if key is None:
            continue
        if m.group(0).lstrip().startswith("{"):
            if depth == 0:
                fields.clear()
            depth += 1
        if depth > 1:
            continue
        val = (quoted or plain).strip()
        if key == "status" and val in _KNOWN_HARNESS_STATUSES:
            saw_status = True
        if key in fields:
            fields.clear()
        fields[key] = val
        if len(fields) == 3:
            _append_receipt_paths(calls, cwd, fields["status"], fields["plan_ref"], fields["document_ref"], paths)
            fields.clear()
    if not paths and not saw_status and cwd:
        return [p for p in _named_plan_paths(calls, cwd) if _safe_is_file(Path(p))]
    return paths


def _delivery_segment_tokens(cmd: str) -> list[str] | None:
    for tokens in _split_shell_segments(cmd):
        if len(tokens) < 4 or not _ORCA_BIN_RE.fullmatch(_basename(tokens[0])) or tokens[1:3] != ["orchestration", "send"]:
            continue
        rest = tokens[3:]
        if any(t in ("--help", "-h", "--dry-run") for t in rest):
            continue
        if _flag_value(rest, "--type", "-t").strip().lower() == "worker_done" and _flag_value(rest, "--outcome").strip().lower() != "failed":
            return tokens
    return None


def is_worker_delivery_command(cmd: str) -> bool:
    return _delivery_segment_tokens(cmd) is not None


def is_orca_dispatch_command(cmd: str) -> bool:
    return bool(cmd and _ORCA_DISPATCH_CMD_RE.search(cmd))


def extract_delivery_args(cmd: str) -> dict[str, Any]:
    tokens = _delivery_segment_tokens(cmd)
    if not tokens:
        return {}
    rest = tokens[3:]
    files_raw = _flag_value(rest, "--files-modified")
    return {
        "report_path": _flag_value(rest, "--report-path"),
        "files_modified": [x.strip() for x in files_raw.split(",") if x.strip()] if files_raw else [],
        "body": _flag_value(rest, "--body"), "body_file": _flag_value(rest, "--body-file"),
        "subject": _flag_value(rest, "--subject"), "task_id": _flag_value(rest, "--task-id"),
        "dispatch_id": _flag_value(rest, "--dispatch-id"),
    }


def _host_home() -> Path:
    override = os.environ.get("DOCS_HARNESS_HOST_HOME", "").strip()
    return Path(override) if override else Path.home()


def default_attestation_path() -> Path:
    override = os.environ.get(ATTESTATION_ENV, "").strip()
    return Path(override) if override else _host_home() / ".docs-harness" / "state" / "plan-review-attestations.json"


def default_pre_tool_log_path() -> Path | None:
    hook_log, override = os.environ.get(DIAG_LOG_ENV, "").strip(), os.environ.get(PRE_TOOL_LOG_ENV, "").strip()
    if hook_log.lower() in ("0", "off", "false", "none") or override.lower() in ("0", "off", "false", "none"):
        return None
    return Path(override) if override else (Path(hook_log).with_name("pre-tool-hook.jsonl") if hook_log else _host_home() / ".docs-harness" / "logs" / "pre-tool-hook.jsonl")


def write_diag_record(log_path: Path | None, rec: dict[str, Any]) -> None:
    if log_path is None:
        return
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        if log_path.is_file() and log_path.stat().st_size >= DIAG_LOG_MAX_BYTES:
            os.replace(log_path, log_path.with_name(log_path.name + ".1"))
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception:
        pass


def write_pre_tool_diag_log(
    log_path: Path | None, *, event: str, dialect: str,
    session_key: str, decision: str, reason_code: str, started_perf: float,
) -> None:
    write_diag_record(log_path, {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event[:32], "dialect": dialect,
        "session_hash": hashlib.sha256(session_key.encode("utf-8", errors="replace")).hexdigest()[:12] if session_key else "",
        "decision": decision, "reason_code": reason_code, "duration_ms": round((time.perf_counter() - started_perf) * 1000.0, 2),
    })


def hash_file_sha256(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
    except OSError:
        return None


def _canon(path: Path) -> str:
    try:
        return path.resolve().as_posix()
    except OSError:
        return path.as_posix()


def _pkey(canonical: str) -> str:
    return hashlib.sha256(canonical.encode("utf-8", errors="replace")).hexdigest()[:24]


def _load_store(store_path: Path, now: float) -> dict[str, Any]:
    empty: dict[str, Any] = {"version": 1, "entries": {}, "pending": {}}
    try:
        loaded = json.loads(store_path.read_text(encoding="utf-8")) if store_path.is_file() else empty
    except (OSError, ValueError):
        return empty
    if not isinstance(loaded, dict):
        return empty
    return {
        "version": 1,
        "entries": {str(k): v for k, v in (loaded.get("entries") or {}).items()
                    if isinstance(v, dict) and isinstance(v.get("attested_at"), (int, float)) and now - float(v["attested_at"]) < ATTESTATION_TTL_SECONDS},
        "pending": {str(k): v for k, v in (loaded.get("pending") or {}).items()
                    if isinstance(v, dict) and isinstance(v.get("challenged_at"), (int, float)) and now - float(v["challenged_at"]) < PENDING_TTL_SECONDS},
    }


def _save_store(store_path: Path, store: dict[str, Any]) -> None:
    entries, pending = store.get("entries") or {}, store.get("pending") or {}
    if len(entries) > ATTESTATION_MAX_ENTRIES:
        entries = dict(sorted(entries.items(), key=lambda kv: float(kv[1].get("attested_at", 0)), reverse=True)[:ATTESTATION_MAX_ENTRIES])
    if len(pending) > PENDING_MAX_ENTRIES:
        pending = dict(sorted(pending.items(), key=lambda kv: float(kv[1].get("challenged_at", 0)), reverse=True)[:PENDING_MAX_ENTRIES])
    payload = json.dumps({"version": 1, "entries": entries, "pending": pending}, ensure_ascii=False, separators=(",", ":"))
    try:
        store_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".attest-", suffix=".tmp", dir=str(store_path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.chmod(tmp_name, 0o600)
            os.replace(tmp_name, store_path)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
    except OSError:
        pass


_MANAGED_PLAN_DOC_MARKER = "<!-- docs-harness:plan-document/v1 -->"


def _is_managed_plan_doc(path: Path) -> bool:
    if not _safe_is_file(path):
        return False
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            head = [handle.readline() for _ in range(3)]
        return any(_MANAGED_PLAN_DOC_MARKER in line for line in head)
    except OSError:
        return False


def _expand_managed_plan_companions(paths: list[Path]) -> list[Path]:
    expanded: list[Path] = []
    seen: set[str] = set()
    for p in paths:
        candidates = [p]
        suf = p.suffix.lower()
        if suf == ".json":
            md = p.with_suffix(".md")
            if _is_managed_plan_doc(md):
                candidates.append(md)
        elif suf == ".md" and _is_managed_plan_doc(p):
            js = p.with_suffix(".json")
            if _safe_is_file(js):
                candidates.append(js)
        for item in candidates:
            c = _canon(item)
            if c not in seen:
                seen.add(c)
                expanded.append(item)
    return expanded


def _expanded_plan_keys(paths: list[Path]) -> set[str]:
    return {_pkey(_canon(p)) for p in _expand_managed_plan_companions(paths)}


def _pending_matches_targets(record: dict[str, Any], target_paths: list[Path] | None) -> bool:
    if not target_paths:
        return True
    raw_pending = record.get("paths") or []
    if not raw_pending:
        return True
    pending_keys = _expanded_plan_keys([Path(raw) for raw in raw_pending])
    target_keys = _expanded_plan_keys(target_paths)
    return bool(target_keys) and target_keys.issubset(pending_keys)


def record_pending_challenge(
    session_hash: str, turn_sig: str, paths: list[Path], *,
    event: str, store_path: Path | None = None, now: float | None = None,
) -> None:
    ts, spath = time.time() if now is None else now, store_path or default_attestation_path()
    store = _load_store(spath, ts)
    canon_paths, hashes = [], {}
    for p in _expand_managed_plan_companions(paths):
        c, d = _canon(p), hash_file_sha256(p)
        if c not in canon_paths:
            canon_paths.append(c)
        if d:
            hashes[c] = d
    store["pending"][f"{session_hash}|{turn_sig}|{event}"] = {
        "session_hash": session_hash, "turn_sig": turn_sig, "paths": canon_paths,
        "challenged_hashes": hashes, "challenged_at": ts, "event": event,
    }
    _save_store(spath, store)


def consume_pending_challenge(
    session_hash: str, turn_sig: str = "", *, event: str = "",
    target_paths: list[Path] | None = None,
    allow_session_fallback: bool = False, store_path: Path | None = None, now: float | None = None,
) -> dict[str, Any] | None:
    ts, spath = time.time() if now is None else now, store_path or default_attestation_path()
    store = _load_store(spath, ts)
    pending = store["pending"]
    matched = ""
    if turn_sig:
        exact_keys = [f"{session_hash}|{turn_sig}|{event}"] if event else []
        exact_keys.append(f"{session_hash}|{turn_sig}")
        for key in exact_keys:
            rec = pending.get(key)
            if isinstance(rec, dict) and (not event or rec.get("event") == event) and _pending_matches_targets(rec, target_paths):
                matched = key
                break
    if not matched and (allow_session_fallback or not turn_sig) and session_hash:
        cands = [
            (k, v) for k, v in pending.items()
            if isinstance(v, dict)
            and v.get("session_hash") == session_hash
            and (not event or v.get("event") == event)
            and _pending_matches_targets(v, target_paths)
        ]
        matched = max(cands, key=lambda kv: float(kv[1].get("challenged_at", 0)))[0] if cands else ""
    if not matched:
        return None
    record = pending.pop(matched)
    _save_store(spath, store)
    return record


def attest_plan_paths(
    paths: list[Path], *, session_hash: str, via: str,
    store_path: Path | None = None, now: float | None = None,
) -> list[str]:
    ts, spath = time.time() if now is None else now, store_path or default_attestation_path()
    store, attested = _load_store(spath, ts), []
    for p in _expand_managed_plan_companions(paths):
        digest, canon = hash_file_sha256(p), _canon(p)
        if digest and is_plan_artifact_path(canon):
            store["entries"][_pkey(canon)] = {
                "canonical_path": canon, "rel_suffix": relative_plan_suffix(canon),
                "content_sha256": digest, "attested_at": ts, "session_hash": session_hash, "via": via,
            }
            attested.append(canon)
    if attested:
        _save_store(spath, store)
    return attested


def verify_plan_paths(
    paths: list[Path], *, rel_hints: list[str] | None = None,
    store_path: Path | None = None, now: float | None = None,
) -> dict[str, list[str]]:
    """按实时内容 SHA-256 核验方案产物：返回 verified / unverified / stale / missing。"""
    entries = _load_store(store_path or default_attestation_path(), time.time() if now is None else now)["entries"]
    res: dict[str, list[str]] = {"verified": [], "unverified": [], "stale": [], "missing": []}
    seen: set[str] = set()
    for p in paths:
        canon = _canon(p)
        if canon in seen or not is_plan_artifact_path(canon):
            continue
        seen.add(canon)
        live = hash_file_sha256(p)
        if live is None:
            res["missing"].append(canon)
        else:
            rec = entries.get(_pkey(canon))
            res["verified" if (rec and rec.get("content_sha256") == live) else ("stale" if rec else "unverified")].append(canon)
    for hint in rel_hints or []:
        suffix = relative_plan_suffix(hint)
        if not suffix or any(relative_plan_suffix(c) == suffix for c in seen):
            continue
        matches = [r for r in entries.values() if r.get("rel_suffix") == suffix and isinstance(r.get("canonical_path"), str)]
        if len(matches) == 1:
            live = hash_file_sha256(Path(matches[0]["canonical_path"]))
            bucket = "verified" if (live and live == matches[0].get("content_sha256")) else ("stale" if live else "unverified")
            res[bucket].append(matches[0]["canonical_path"] if live else suffix)
        else:
            res["unverified"].append(suffix)
    return res


def resolve_candidate_plan_paths(
    raw_paths: list[str], base_dirs: list[str], *, extra_text: str = "",
) -> tuple[list[Path], list[str]]:
    valid_norms = [_norm(raw) for raw in raw_paths]
    valid_norms = [norm for norm in valid_norms if is_plan_artifact_path(norm)]
    if not valid_norms:
        return ([], [])
    needs_roots = any(not _is_unc_path(norm) and not Path(norm).is_absolute() for norm in valid_norms)
    roots: list[Path] = []
    if needs_roots:
        roots = [Path(d) for d in base_dirs if _safe_is_dir(Path(d))]
        for m in _ABS_DIR_RE.finditer(extra_text or ""):
            raw_dir = next((g for g in m.groups() if g), "").rstrip(".,;:!?)]}")
            if not raw_dir or _is_unc_path(raw_dir):
                continue
            cand = Path(raw_dir)
            parent = cand if _safe_is_dir(cand) else cand.parent
            if _safe_is_dir(parent) and parent not in roots and len(roots) < 12:
                roots.append(parent)
    resolved, hints, seen = [], [], set()
    for norm in valid_norms:
        if _is_unc_path(norm):
            suffix = relative_plan_suffix(norm)
            if suffix and suffix not in hints:
                hints.append(suffix)
            continue
        p = Path(norm)
        found: Path | None = None
        try:
            if p.is_absolute() and _safe_is_file(p):
                found = p.resolve()
            elif not p.is_absolute():
                found = next(
                    ((r / norm).resolve() for r in roots if _safe_is_file(r / norm)), None,
                )
        except (OSError, ValueError):
            found = None
        if found is not None:
            c = _canon(found)
            if c not in seen:
                seen.add(c)
                resolved.append(found)
        else:
            suffix = relative_plan_suffix(norm)
            if suffix and suffix not in hints:
                hints.append(suffix)
    return (resolved, hints)


def complete_pending_stop_attestation(
    session_hash: str, turn_sig: str, written_paths: list[Path], *, attestation_path: Path | None,
) -> None:
    """只签发本轮真正待复核的方案文件及其同身份修订版本，不连带签发无关方案。"""
    pending = consume_pending_challenge(session_hash, turn_sig, event="Stop", allow_session_fallback=True, store_path=attestation_path)
    if pending:
        pending_paths = [Path(raw) for raw in (pending.get("paths") or [])]
        if pending_paths:
            pending_keys = _expanded_plan_keys(pending_paths)
            targets = list(pending_paths)
            for item in written_paths:
                if _pkey(_canon(item)) in pending_keys and item not in targets:
                    targets.append(item)
        else:
            targets = list(written_paths)
        if targets:
            attest_plan_paths(targets, session_hash=session_hash, via="stop_review", store_path=attestation_path)


def collect_turn_plan_artifacts(
    state: dict[str, Any], user_text: str, final_reply: str, session_paths: list[str],
) -> tuple[list[Path], list[Path], list[str]]:
    extra_text = f"{user_text}\n{final_reply}"
    written, _ = resolve_candidate_plan_paths(list(state.get("written_plan_paths") or []), session_paths, extra_text=extra_text)
    ref_raw = list(state.get("read_plan_paths") or []) + extract_plan_paths_from_text(user_text) + extract_plan_paths_from_text(final_reply)
    refs, hints = resolve_candidate_plan_paths(ref_raw, session_paths, extra_text=extra_text)
    return (written, refs, hints)


def evaluate_orca_bot_stop(
    state: dict[str, Any], written_paths: list[Path], ref_paths: list[Path], ref_hints: list[str],
    *, plan_challenge_reason: str, attestation_path: Path | None,
) -> tuple[str, str, list[Path]]:
    all_paths = written_paths + [p for p in ref_paths if p not in written_paths]
    ver = verify_plan_paths(all_paths, rel_hints=ref_hints, store_path=attestation_path) if (all_paths or ref_hints) else None
    pending = [Path(p) for p in (ver["stale"] + ver["unverified"]) if Path(p).is_file()] if ver else []
    if state.get("dispatched_worker") and not written_paths and not (ver and (ver["stale"] or ver["unverified"])):
        return ("", "orca_bot_dispatch_exempt", [])
    if state["edited_code"] and not (ver and (ver["stale"] or ver["unverified"])):
        return ("", "no_trigger", [])
    if ver and ver["verified"] and not ver["stale"] and not ver["unverified"]:
        return ("", "verified_plan_artifact", [])
    if ver and (ver["stale"] or ver["unverified"]):
        return (plan_challenge_reason, "orca_bot_stale_plan" if ver["stale"] else "orca_bot_unverified_plan", pending)
    if state.get("created_plan") and not state["edited_code"]:
        return (plan_challenge_reason, "orca_bot_unverified_plan", pending)
    return ("", "no_trigger", [])


def extract_pre_tool_command(payload: dict[str, Any], dialect: str) -> tuple[str, str]:
    if dialect == "antigravity":
        tc = payload.get("toolCall") if isinstance(payload.get("toolCall"), dict) else {}
        args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
        return (str(tc.get("name") or ""), str(args.get("CommandLine") or args.get("command") or args.get("cmd") or ""))
    name, inp = str(payload.get("tool_name") or ""), payload.get("tool_input")
    if isinstance(inp, str):
        try:
            inp = json.loads(inp)
        except json.JSONDecodeError:
            return (name, inp)
    if not isinstance(inp, dict):
        return (name, "")
    cmd = str(inp.get("command") or inp.get("cmd") or inp.get("CommandLine") or inp.get("input") or inp.get("code") or "")
    if name == "exec" and "worker_done" in cmd:
        for m in re.finditer(r"""(['"`])((?:\\.|(?!\1).)*worker_done(?:\\.|(?!\1).)*)\1""", cmd, re.S):
            cand = m.group(2).replace("\\n", "\n").replace("\\'", "'").replace('\\"', '"')
            if is_worker_delivery_command(cand):
                return (name, cand)
    return (name, cmd)


def _format_pre_tool_deny(dialect: str, reason: str) -> dict[str, Any]:
    if dialect == "antigravity":
        return {"decision": "deny", "reason": reason}
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}


def _read_body_file_text(body_file: str, base_dirs: list[str]) -> str:
    if not body_file:
        return ""
    p = Path(body_file)
    for cand in ([p] if p.is_absolute() else [Path(d) / body_file for d in base_dirs]):
        try:
            if cand.is_file() and cand.stat().st_size <= 262_144:
                return cand.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
    return ""


def evaluate_pre_tool_use(
    payload: dict[str, Any], *, dialect: str, session_key: str, turn_sig: str,
    session_paths: list[str], state: dict[str, Any], user_text: str,
    plan_challenge_reason: str, opt_out_re: re.Pattern[str],
    attestation_path: Path | None = None,
) -> tuple[dict[str, Any], str]:
    """在 `worker_done` 交付命令执行前拦截未完成当前内容哈希治本复核的方案产物。"""
    if payload.get("review_only") is True:
        return ({}, "review_only")
    _, cmd = extract_pre_tool_command(payload, dialect)
    if not is_worker_delivery_command(cmd):
        return ({}, "not_delivery_command")
    if user_text and opt_out_re.search(user_text):
        return ({}, "user_opt_out")
    dargs = extract_delivery_args(cmd)
    body_text = dargs.get("body", "") or _read_body_file_text(dargs.get("body_file", ""), session_paths)
    raw = list(state.get("written_plan_paths") or [])
    for item in [dargs.get("report_path", ""), *list(dargs.get("files_modified") or []), *extract_plan_paths_from_text(body_text)]:
        if item and is_plan_artifact_path(item) and item not in raw:
            raw.append(item)
    resolved_paths, _ = resolve_candidate_plan_paths(raw, session_paths, extra_text=body_text)
    shash = hashlib.sha256(session_key.encode("utf-8", errors="replace")).hexdigest()[:12] if session_key else ""
    if state.get("edited_code") and not state.get("written_plan_paths") and not is_plan_artifact_path(dargs.get("report_path", "")):
        return ({}, "edited_code_delivery")
    if resolved_paths:
        ver = verify_plan_paths(resolved_paths, store_path=attestation_path)
        pending = [Path(p) for p in ver["stale"] + ver["unverified"]]
        if not pending:
            return ({}, "verified_plan_artifact")
        if consume_pending_challenge(shash, turn_sig, event="PreToolUse", target_paths=pending, store_path=attestation_path):
            attest_plan_paths(pending, session_hash=shash, via="pre_tool_use_review", store_path=attestation_path)
            return ({}, "plan_delivery_attested")
        record_pending_challenge(shash, turn_sig, pending, event="PreToolUse", store_path=attestation_path)
        return (_format_pre_tool_deny(dialect, plan_challenge_reason), "plan_delivery_stale_plan" if ver["stale"] else "plan_delivery_gate")
    if state.get("created_plan") and not state.get("edited_code"):
        if consume_pending_challenge(shash, turn_sig, event="PreToolUse", store_path=attestation_path):
            return ({}, "plan_delivery_attested")
        record_pending_challenge(shash, turn_sig, [], event="PreToolUse", store_path=attestation_path)
        return (_format_pre_tool_deny(dialect, plan_challenge_reason), "plan_delivery_gate")
    return ({}, "no_unverified_plan")
