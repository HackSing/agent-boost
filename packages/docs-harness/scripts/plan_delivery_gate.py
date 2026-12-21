#!/usr/bin/env python3
"""方案产物识别、SHA-256 复核凭证、PreToolUse 交付门禁与 Orca 主对话精细分流。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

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
_NON_PLAN_ARTIFACT_RE = re.compile(r"(mockup|wireframe|prototype|visual[_-]?preview|ui[_-]?preview|walkthrough|screenshot)", re.I)
_EXCLUDED_PLAN_PREFIX_RE = re.compile(r"(^|/)(tests?|__tests__|fixtures|testdata|mocks|examples|node_modules|\.git)/", re.I)
_PLAN_SUFFIX_RE = re.compile(
    r"(?:^|/)((?:docs/|\.docs-harness/)?plans/(?!archive/)[^/]+(?:/[^/]+)*\.(?:md|json)"
    r"|brain/[^/]+/[^/]*plan[^/]*\.md|implementation_plan\.md)$", re.I,
)
_INLINE_PLAN_PATH_RE = re.compile(
    r"""(?<![A-Za-z0-9_])((?:file://)?(?:[A-Za-z]:)?(?:[^\s"'`<>|;()\[\]{}]*[\\/])?(?:docs[\\/]plans[\\/]|\.docs-harness[\\/]plans[\\/]|plans[\\/])[^\s"'`<>|;()\[\]{},，。；：！？]+\.(?:md|json)|(?:file://)?(?:[A-Za-z]:)?(?:[^\s"'`<>|;()\[\]{}]*[\\/])?implementation_plan\.md)""",
    re.I,
)
_PATCH_FILE_RE = re.compile(r"(?m)^(?:\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+|\*\*\*\s+Move\s+to:\s+|\+\+\+\s+(?:b/)?)(.+?)\s*$")
_HARNESS_PLAN_WRITE_RE = re.compile(r"harness\.py\s+plan\s+(?:create|amend)\b", re.I)
_SHELL_REDIRECT_RE = re.compile(
    r"""(?:>>?|\btee(?:\s+-a)?|\bcp\s+\S+|\bmv\s+\S+|\bsed\s+-i[^\s]*|\bperl\s+-[^\s]*i[^\s]*)\s+["']?([^\s"'|;&]+)["']?"""
)
_SCRIPT_WRITE_HINT_RE = re.compile(
    r"""(?:\bwrite_text\s*\(|\bwrite_bytes\s*\(|\bwritelines\s*\(|\bwriteFile(?:Sync)?\s*\(|\bcreateWriteStream\s*\(|\bfs\.write|\bshutil\.copy|\bos\.replace|\bopen\s*\([^)]*['"][wax+r]*[wax+]['"]|\bmode\s*=\s*['"][wax+]|>>?|\btee\b|\bcat\s+<<)""",
    re.I,
)
_ORCA_BIN_RE = re.compile(r"^(?:.*/|\\)?orca(?:-(?:dev|ide|cli))?(?:\.exe|\.cmd)?$", re.I)
_SHELL_WRAPPER_RE = re.compile(r"^(?:.*/|\\)?(?:ba|z|da|a)?sh(?:\.exe)?$", re.I)
_SHELL_SEG_SPLIT_RE = re.compile(r"\s*(?:&&|\|\||;|\n)\s*")
_ORCA_DISPATCH_CMD_RE = re.compile(
    r"\borca(?:-(?:dev|ide|cli))?\s+(?:orchestration\s+(?:worker-start|send\b(?=.*--to\b))|worktree\s+create\b|bot\s+work\b)", re.I,
)
_BOT_DISPATCH_REPLY_RE = re.compile(
    r"(?:已派发|已派给|已启动|已安排|已转交|已通知|已委派|已拉起|已分发|等待.{0,8}回报|完成后.{0,8}汇报|稍后汇总)", re.I,
)
_BOT_PLAN_DELIVERY_RE = re.compile(
    r"(?m)(?:^(?:#{1,4}\s*|\*\*|[-*]\s*\*\*|\d+[.、]\s*\*\*).*?(?:修复方案|治本方案|治本修复|改造方案|重构方案|"
    r"实施方案|落地方案|方案汇总|方案结论|方案评审|最终方案|根因分析|根因与方案|具体改动|修改方案|fix\s+plan|remediation\s+plan)"
    r"|(?:修复方案|治本方案|方案结论|根因是|根因在|建议方案)[：:])", re.I,
)
_BOT_PLAN_STRUCTURE_RE = re.compile(
    r"(?:(?:改动|修改|新增|拆分|重构|替换|移除)[^。\n]{0,24}(?:文件|模块|钩子|接口|路径|脚本|状态)|"
    r"(?:方案|步骤|阶段)\s*[1一①].{0,80}(?:方案|步骤|阶段)\s*[2二②])", re.S,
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
    if not norm or norm.rsplit("/", 1)[-1].lower() in EXCLUDED_PLAN_BASENAMES:
        return False
    m = _PLAN_SUFFIX_RE.search(norm)
    if not m or _EXCLUDED_PLAN_PREFIX_RE.search(norm[: m.start()] + "/"):
        return False
    return not ("brain/" in m.group(1).lower() and _NON_PLAN_ARTIFACT_RE.search(norm.rsplit("/", 1)[-1]))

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

def extract_shell_plan_writes(cmd: str) -> tuple[bool, list[str], list[str]]:
    if not cmd or not isinstance(cmd, str):
        return (False, [], [])
    written, read_only = [], []
    is_write = bool(_HARNESS_PLAN_WRITE_RE.search(cmd) and "--dry-run" not in cmd)
    for m in _SHELL_REDIRECT_RE.finditer(cmd):
        cand = _norm(m.group(1))
        if is_plan_artifact_path(cand) and cand not in written:
            written.append(cand)
            is_write = True
    mentioned = extract_plan_paths_from_text(cmd)
    if mentioned:
        if is_write or _SCRIPT_WRITE_HINT_RE.search(cmd):
            is_write = True
            written.extend(p for p in mentioned if p not in written)
        else:
            read_only.extend(p for p in mentioned if p not in written and p not in read_only)
    return (is_write, written, read_only)


def _split_shell_segments(cmd: str) -> list[list[str]]:
    segments, queue = [], [cmd or ""]
    for _ in range(4):
        if not queue:
            break
        for raw_seg in _SHELL_SEG_SPLIT_RE.split(queue.pop(0)):
            seg = raw_seg.strip()
            if not seg:
                continue
            try:
                tokens = shlex.split(seg)
            except ValueError:
                tokens = seg.split()
            i = 0
            while i < len(tokens) and "=" in tokens[i] and not tokens[i].startswith("-") and tokens[i].split("=", 1)[0].isidentifier():
                i += 1
            if i < len(tokens) and tokens[i] == "env":
                i += 1
                while i < len(tokens) and (tokens[i].startswith("-") or "=" in tokens[i]):
                    i += 1
            tokens = tokens[i:]
            if not tokens:
                continue
            if len(tokens) >= 3 and _SHELL_WRAPPER_RE.match(tokens[0]):
                for j in range(1, len(tokens) - 1):
                    if tokens[j].startswith("-") and "c" in tokens[j][1:]:
                        queue.append(tokens[j + 1])
                        break
            segments.append(tokens)
    return segments


def _flag_value(tokens: list[str], *flags: str) -> str:
    for idx, tok in enumerate(tokens):
        for flag in flags:
            if tok == flag and idx + 1 < len(tokens):
                return tokens[idx + 1]
            if tok.startswith(flag + "="):
                return tok.split("=", 1)[1]
    return ""


def _delivery_segment_tokens(cmd: str) -> list[str] | None:
    for tokens in _split_shell_segments(cmd):
        if len(tokens) < 4 or not _ORCA_BIN_RE.match(tokens[0]) or tokens[1:3] != ["orchestration", "send"]:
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

def record_pending_challenge(
    session_hash: str, turn_sig: str, paths: list[Path], *,
    event: str, store_path: Path | None = None, now: float | None = None,
) -> None:
    ts, spath = time.time() if now is None else now, store_path or default_attestation_path()
    store = _load_store(spath, ts)
    canon_paths, hashes = [], {}
    for p in paths:
        c, d = _canon(p), hash_file_sha256(p)
        if c not in canon_paths:
            canon_paths.append(c)
        if d:
            hashes[c] = d
    store["pending"][f"{session_hash}|{turn_sig}"] = {
        "session_hash": session_hash, "turn_sig": turn_sig, "paths": canon_paths,
        "challenged_hashes": hashes, "challenged_at": ts, "event": event,
    }
    _save_store(spath, store)

def consume_pending_challenge(
    session_hash: str, turn_sig: str = "", *, event: str = "",
    allow_session_fallback: bool = False, store_path: Path | None = None, now: float | None = None,
) -> dict[str, Any] | None:
    ts, spath = time.time() if now is None else now, store_path or default_attestation_path()
    store = _load_store(spath, ts)
    pending, key = store["pending"], f"{session_hash}|{turn_sig}" if turn_sig else ""
    matched = key if key and key in pending else ""
    if not matched and (allow_session_fallback or not turn_sig) and session_hash:
        cands = [(k, v) for k, v in pending.items() if v.get("session_hash") == session_hash and (not event or v.get("event") == event)]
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
    for p in paths:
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


def _git_dirty_plan_files(root: Path, *, recent_seconds: float, now: float) -> list[Path]:
    try:
        proc = subprocess.run(
            ["git", "status", "--porcelain=v1", "--untracked-files=all", "--", "docs/plans", "plans", ".docs-harness/plans"],
            cwd=str(root), capture_output=True, text=True, encoding="utf-8", timeout=1.5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    found: list[Path] = []
    for line in proc.stdout.splitlines():
        if len(line) < 4:
            continue
        rel = line[3:].strip().split(" -> ")[-1].strip().strip('"')
        if not is_plan_artifact_path(rel):
            continue
        cand = (root / rel).resolve()
        try:
            if cand.is_file() and (recent_seconds <= 0 or (now - cand.stat().st_mtime) <= recent_seconds):
                found.append(cand)
        except OSError:
            continue
    return found


def discover_workspace_plan_files(
    workspace_dirs: list[str], *, recent_seconds: float = 3600.0, now: float | None = None,
) -> list[Path]:
    ts, home, discovered, seen = time.time() if now is None else now, _host_home().resolve(), [], set()
    for raw_dir in workspace_dirs:
        try:
            root = Path(raw_dir).resolve()
        except OSError:
            continue
        if not root.is_dir() or root in (home, root.parent) or not any((root / r).is_dir() for r in ("docs/plans", "plans", ".docs-harness/plans")):
            continue
        cands = _git_dirty_plan_files(root, recent_seconds=recent_seconds, now=ts)
        if not cands and not (root / ".git").exists():
            for rel in ("docs/plans", "plans", ".docs-harness/plans"):
                pdir = root / rel
                for child in (pdir.iterdir() if pdir.is_dir() else ()):
                    try:
                        if child.is_file() and is_plan_artifact_path(child.as_posix()) and (recent_seconds <= 0 or (ts - child.stat().st_mtime) <= recent_seconds):
                            cands.append(child.resolve())
                    except OSError:
                        continue
        for cand in cands:
            c = _canon(cand)
            if c not in seen:
                seen.add(c)
                discovered.append(cand)
    return discovered


def is_substantive_bot_plan_delivery(reply: str, *, quoted_re: re.Pattern[str]) -> bool:
    cleaned = quoted_re.sub("", reply or "").strip()
    if len(cleaned) < 90 or (_BOT_DISPATCH_REPLY_RE.search(cleaned) and not _BOT_PLAN_DELIVERY_RE.search(cleaned) and len(cleaned) < 360):
        return False
    return bool(_BOT_PLAN_DELIVERY_RE.search(cleaned)) or (len(cleaned) >= 240 and bool(_BOT_PLAN_STRUCTURE_RE.search(cleaned)))

def is_pure_bot_dispatch(reply: str, *, dispatched_worker: bool, quoted_re: re.Pattern[str]) -> bool:
    if not dispatched_worker:
        return False
    cleaned = quoted_re.sub("", reply or "").strip()
    return (not cleaned) or (not (_BOT_PLAN_DELIVERY_RE.search(cleaned) and len(cleaned) >= 180) and (len(cleaned) < 320 or bool(_BOT_DISPATCH_REPLY_RE.search(cleaned))))

def complete_pending_stop_attestation(
    session_hash: str, turn_sig: str, candidate_paths: list[Path], *, attestation_path: Path | None,
) -> None:
    pending = consume_pending_challenge(session_hash, turn_sig, event="Stop", allow_session_fallback=True, store_path=attestation_path)
    if pending:
        targets = list(candidate_paths) + [Path(raw) for raw in (pending.get("paths") or []) if Path(raw) not in candidate_paths]
        if targets:
            attest_plan_paths(targets, session_hash=session_hash, via="stop_review", store_path=attestation_path)

def collect_turn_plan_artifacts(
    state: dict[str, Any], user_text: str, final_reply: str, session_paths: list[str], *, is_orca_bot: bool,
) -> tuple[list[Path], list[Path], list[str]]:
    extra_text = f"{user_text}\n{final_reply}"
    written, _ = resolve_candidate_plan_paths(list(state.get("written_plan_paths") or []), session_paths, extra_text=extra_text)
    ref_raw = list(state.get("read_plan_paths") or []) + extract_plan_paths_from_text(user_text) + extract_plan_paths_from_text(final_reply)
    refs, hints = resolve_candidate_plan_paths(ref_raw, session_paths, extra_text=extra_text)
    if not is_orca_bot and (state.get("inspected_code") or state.get("created_plan") or ref_raw):
        written.extend(p for p in discover_workspace_plan_files(session_paths, recent_seconds=3600.0) if p not in written)
    return (written, refs, hints)

def evaluate_orca_bot_stop(
    final_reply: str, state: dict[str, Any], written_paths: list[Path], ref_paths: list[Path], ref_hints: list[str],
    *, plan_challenge_reason: str, quoted_re: re.Pattern[str], is_closeout: bool, is_negated: bool,
    attestation_path: Path | None,
) -> tuple[str, str, list[Path]]:
    cleaned = quoted_re.sub("", final_reply).strip()
    all_paths = written_paths + [p for p in ref_paths if p not in written_paths]
    ver = verify_plan_paths(all_paths, rel_hints=ref_hints, store_path=attestation_path) if (all_paths or ref_hints) else None
    pending = [Path(p) for p in (ver["stale"] + ver["unverified"]) if Path(p).is_file()] if ver else []
    if is_pure_bot_dispatch(final_reply, dispatched_worker=bool(state.get("dispatched_worker")), quoted_re=quoted_re) and not written_paths:
        return ("", "orca_bot_dispatch_exempt", [])
    if state["edited_code"] and not (ver and (ver["stale"] or ver["unverified"])):
        return ("", "no_trigger", [])
    if ver and ver["verified"] and not ver["stale"] and not ver["unverified"]:
        return ("", "verified_plan_artifact", [])
    if ver and (ver["stale"] or ver["unverified"]):
        if not cleaned or is_closeout or is_negated:
            return ("", "no_trigger", [])
        if state.get("dispatched_worker") and len(cleaned) < 120:
            return ("", "orca_bot_dispatch_exempt", [])
        return (plan_challenge_reason, "orca_bot_stale_plan" if ver["stale"] else "orca_bot_unverified_plan", pending)
    if cleaned and not is_closeout and not is_negated and is_substantive_bot_plan_delivery(final_reply, quoted_re=quoted_re):
        return (plan_challenge_reason, "orca_bot_plan_gate", pending)
    return ("", "no_trigger", [])

def _extract_pre_tool_command(payload: dict[str, Any], dialect: str) -> tuple[str, str]:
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
    plan_challenge_reason: str, opt_out_re: re.Pattern[str], quoted_re: re.Pattern[str],
    attestation_path: Path | None = None,
) -> tuple[dict[str, Any], str]:
    """在 `worker_done` 交付命令执行前拦截未完成当前内容哈希治本复核的方案产物。"""
    if payload.get("review_only") is True:
        return ({}, "review_only")
    _, cmd = _extract_pre_tool_command(payload, dialect)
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
    resolved_paths.extend(p for p in discover_workspace_plan_files(session_paths, recent_seconds=7200.0) if p not in resolved_paths)
    shash = hashlib.sha256(session_key.encode("utf-8", errors="replace")).hexdigest()[:12] if session_key else ""
    if state.get("edited_code") and not state.get("written_plan_paths") and not is_plan_artifact_path(dargs.get("report_path", "")):
        return ({}, "edited_code_delivery")
    if resolved_paths:
        ver = verify_plan_paths(resolved_paths, store_path=attestation_path)
        pending = [Path(p) for p in ver["stale"] + ver["unverified"]]
        if not pending:
            return ({}, "verified_plan_artifact")
        if consume_pending_challenge(shash, turn_sig, event="PreToolUse", store_path=attestation_path):
            attest_plan_paths(resolved_paths, session_hash=shash, via="pre_tool_use_review", store_path=attestation_path)
            return ({}, "plan_delivery_attested")
        record_pending_challenge(shash, turn_sig, pending, event="PreToolUse", store_path=attestation_path)
        return (_format_pre_tool_deny(dialect, plan_challenge_reason), "plan_delivery_stale_plan" if ver["stale"] else "plan_delivery_gate")
    if not state.get("edited_code") and state.get("inspected_code") and is_substantive_bot_plan_delivery(body_text, quoted_re=quoted_re):
        if consume_pending_challenge(shash, turn_sig, event="PreToolUse", store_path=attestation_path):
            return ({}, "plan_delivery_inline_reviewed")
        record_pending_challenge(shash, turn_sig, [], event="PreToolUse", store_path=attestation_path)
        return (_format_pre_tool_deny(dialect, plan_challenge_reason), "plan_delivery_inline_gate")
    return ({}, "no_unverified_plan")
