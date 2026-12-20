"""Isolated, one-shot adapter. Never enter the CLI usage logger."""
import sys

if sys.version_info < (3, 9):
    print('{"reason":"python_version"}')
    sys.exit(2)

import argparse
import encodings.utf_8_sig
import json
import os
import re
import stat
import time
from pathlib import Path

scripts = Path(__file__).resolve().parents[1] / "packages/docs-harness/scripts"
sys.path.insert(0, str(scripts))
import harness
import asset_checks


class UnsafeRead(Exception):
    pass


def guard(root):
    # The controller is trusted. Restrict its data-driven opens and walks,
    # including references nested inside JSON and Markdown.
    def audit(event, args):
        if event in ("subprocess.Popen", "os.system", "os.exec", "os.posix_spawn",
                     "os.remove", "os.rename", "os.mkdir", "os.rmdir", "socket.connect"):
            raise UnsafeRead
        if event not in ("open", "os.listdir", "os.scandir"):
            return
        if not isinstance(args[0], str):
            raise UnsafeRead
        path = Path(args[0])
        if ".." in path.parts or not path.is_relative_to(root):
            raise UnsafeRead
        current = root
        for part in path.relative_to(root).parts:
            current /= part
            if current.is_symlink():
                raise UnsafeRead
        if event == "open":
            if args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC):
                raise UnsafeRead
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise UnsafeRead
            if info.st_size > 16 * 1024 * 1024:
                raise UnsafeRead

    sys.addaudithook(audit)


def finding(message):
    # Controller messages may interpolate statements, unknown keys or values.
    if message.startswith("WARN: AGENTS.md: 文件大小 "):
        return "AGENTS.md: 文件大小超过上限"
    if message.startswith("FAIL: 方案文档体系不完整"):
        return "方案文档体系不完整"
    if message.startswith("FAIL: docs/runtime-verification/") and "运行态证据包校验失败" in message:
        return "runtime.verification"
    group, _ = asset_checks._warning_group(message)
    prefix = re.match(r"(?:FAIL|WARN): (Knowledge|Acceptance|ADR|Plan):", message)
    label = prefix[1] if prefix else group
    for detail in ("资产结构不完整", "Markdown 投影标记无效", "条目路径无效",
                   "条目没有对应活资产", "横幅取值非法", "前 3 行内缺少状态横幅",
                   "知识证据不存在", "source_refs 越出项目目录"):
        if detail in message:
            return label + " " + detail
    return label


def assets(target):
    # No git status (including fsmonitor), compiler discovery or project code.
    # None means the controller conservatively checks every runtime packet.
    asset_checks._changed_runtime_tasks = lambda _: None
    import runtime_check
    import visual_review

    # Without Git we cannot prove a legacy exemption. Both the imported
    # image-check alias and the review validator must enforce current rules.
    def untouched(*_):
        return False

    runtime_check._is_untouched_packet = untouched
    visual_review.is_untouched_committed_packet = untouched
    runtime_check._git_ignored_set = lambda *_: None

    def skipped(_):
        return {"checked": None}

    def plans(root, quick):
        return harness.command_plan_check(argparse.Namespace(
            target=str(root), strict=False, fast=quick))[1]

    result = harness.run_assets_check(
        target, fast=True, strict=False, plan_checker=plans,
        knowledge_checker=harness.check_knowledge_assets,
        acceptance_checker=harness.check_acceptance_assets,
        adr_checker=harness.check_adr_assets,
        script_hygiene_checker=skipped, structure_checker=skipped)
    del result["summary"]  # Upstream summary claims all checks ran.
    result["failureCount"] = len(result["failures"])
    truncated = any(len(result[key]) > 40 for key in ("warnings", "failures"))
    for key in ("warnings", "failures"):
        result[key] = list(dict.fromkeys(finding(item) for item in result[key][:40]))
    warnings = result.pop("warnings")
    warnings.append("assets-check --fast: Git, ScriptHygiene and Structure skipped. "
                    "Diagnostic details are redacted.")
    return int(result["status"] != "passed"), dict(
        data=result, warnings=warnings, truncated=truncated)


def knowledge(target, query):
    if not harness.query_tokens(query):
        return 2, {"reason": "invalid_query"}
    code, result = harness.knowledge_query(argparse.Namespace(
        target=str(target), query=query, scope=[], limit=5, max_chars=4000))
    refs = []
    limited = result["omitted"]["count"]
    hidden = 0
    for ref in result["refs"]:
        # Exempt only this conventional basename. Still screen its parents.
        screened = re.sub(r"/design-tokens\.md(?::\d+)?$", "", ref)
        if (len(ref) > 256 or not re.fullmatch(r"docs/[\w./ -]+\.(?:json|md|txt)(?::\d+)?", ref)
                or any(part.startswith(".") for part in Path(ref).parts)
                or re.search(r"(?i)(sk-|gh[pousr]_|github_pat_|AKIA|api[_-]?key|password|token|secret|[a-z0-9]{32})", screened)):
            hidden += 1
        else:
            if ref not in refs:
                refs.append(ref)
    warnings = ["Git disabled. Query includes untracked and ignored docs."]
    if limited:
        warnings.append("knowledge_limited")
    if hidden:
        warnings.append("knowledge_refs_redacted")
    if any(fact.get("source_ok") is False for fact in result["facts"]):
        warnings.append("Some knowledge sources could not be verified.")
    conflicts = len(result["conflicts"])
    if conflicts:
        warnings.append("Managed knowledge conflicts detected.")
    return code, dict(data=dict(refs=refs, conflictCount=conflicts, omitted=limited + hidden),
                      warnings=warnings, truncated=False)


def main():
    target = Path(sys.argv[1])
    query = json.load(sys.stdin)
    # Warm up lazy stdlib imports before restricting file access.
    time.strptime("2000", "%Y")
    guard(target)
    # Force the non-Git docs walk without probing target config.
    harness.git_root = lambda _: None
    for name in (".docs-harness", ".docs-harness/config.json", "docs", "AGENTS.md"):
        if (target / name).is_symlink():
            raise UnsafeRead
    return assets(target) if query is None else knowledge(target, query)


try:
    code, payload = main()
except UnsafeRead:
    code, payload = 1, {"reason": "unsafe_access"}
except harness.HarnessError as exc:
    code, payload = exc.exit_code, {"reason": "controller_error"}
except Exception:
    code, payload = 1, {"reason": "controller_error"}
print(json.dumps(payload, ensure_ascii=False))
sys.exit(code)
