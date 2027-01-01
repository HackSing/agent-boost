"""收尾报告骨架预填（report init）、字段校验（report check）与一键收尾总检（report closeout）。"""

from __future__ import annotations

import argparse
import datetime
import json
import re
import subprocess
from pathlib import Path
from typing import Any, Callable

from asset_checks import preview_warnings
from managed_assets import atomic_write_text

REPORTS_DIR_RELATIVE = ".docs-harness/reports"
REPORT_SKELETON_V2_MARKER = "<!-- docs-harness:report-skeleton/v2 -->"
_TASK_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_GENERIC_WARNING_STEMS = frozenset({
    "readme", "index", "packet", "changelog", "agents", "claude",
    "config", "version", "todo", "skill", "package",
})
_DATE_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-")

REQUIRED_FIELDS = ("path", "command", "exit", "layer", "uncovered")
FIELD_LABELS = {
    "path": "改动路径",
    "command": "验证命令",
    "exit": "退出结果",
    "layer": "验证层级（验收层）",
    "uncovered": "未覆盖项",
}
_MANAGED_SKELETON_PLACEHOLDERS: tuple[tuple[str, str], ...] = (
    ("<填写本次改动的文件路径>", "改动路径"),
    ("<填写实际执行的验证命令与退出码", "验证命令与退出码"),
    ("<填写 focused_test / repository_full_test /", "验证层级"),
    ("<无，或列出未覆盖范围与原因>", "未覆盖项"),
    ("<全程后台无头验证，前台持续时长 0 秒", "前台/后台验证说明"),
    ("<否/是，说明复用了哪些既有实现>", "重复逻辑自查"),
    ("<无，或一句话说明每个新增抽象的职责>", "新增抽象职责自查"),
    ("<说明真实生产产物经哪条边界喂回消费端", "测试接缝与真实载荷自查"),
    ("<说明按哪条产品一致性规则横查了哪些伴生面", "产品伴生面联动自查"),
)
_LAYER_ENUM_RE = re.compile(
    r"\b(?:focused_test|repository_full_test|local_runtime|package_or_install|real_device)\b"
)
_SECTION_HEADING_RE = re.compile(r"(?m)^##\s+(.+?)\s*$")
_PATH = re.compile(r"`[^`\n]*[./\\][^`\n]*`|(?:^|\s)(?:[\w.-]+/)+[\w.-]+\.[A-Za-z0-9]+")
_COMMAND = re.compile(
    r"(?m)(?:^|[\s`])(?:python[0-9]*(?:\.[0-9]+)*|pytest|npm|pnpm|yarn|cargo|go test|dotnet|gradle|mvn|make|bash|node|flutter|dart|git)\b"
)
_EXIT = re.compile(
    r"退出(?:码|状态)?[*_`]*\s*[:：]?\s*[*_`]*\d"
    r"|exit[_ ]?code"
    r"|exit[*_`]*\s*(?:[:=]|\s)\s*[*_`]*\d"
    r"|EXIT=|返回码",
    re.IGNORECASE,
)
_LAYER = re.compile(r"验收层|验证层级")
_UNCOVERED = re.compile(r"未覆盖")


def report_fields(text: str) -> dict[str, bool]:
    return {
        "path": bool(_PATH.search(text)),
        "command": bool(_COMMAND.search(text)),
        "exit": bool(_EXIT.search(text)),
        "layer": bool(_LAYER.search(text)),
        "uncovered": bool(_UNCOVERED.search(text)),
    }


def _latest_managed_segment(text: str) -> tuple[str, bool]:
    idx = text.rfind(REPORT_SKELETON_V2_MARKER)
    if idx < 0:
        return text, False
    return text[idx:], True


def _section_body(text: str, heading_pattern: str) -> str | None:
    matches = list(_SECTION_HEADING_RE.finditer(text))
    for i, match in enumerate(matches):
        if re.search(heading_pattern, match.group(1)):
            start = match.end()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            return text[start:end].strip()
    return None


def _managed_placeholder_issues(segment: str) -> list[str]:
    issues: list[str] = []
    for needle, label in _MANAGED_SKELETON_PLACEHOLDERS:
        if needle in segment and label not in issues:
            issues.append(label)
    layer_body = _section_body(segment, r"验证层级|验收层")
    if layer_body is not None and "验证层级" not in issues:
        cleaned = re.sub(r"^[-\s*`]+|[-\s*`]+$", "", layer_body)
        if not cleaned or (not _LAYER_ENUM_RE.search(layer_body) and len(cleaned) < 4):
            issues.append("验证层级")
    uncovered_body = _section_body(segment, r"未覆盖")
    if uncovered_body is not None and "未覆盖项" not in issues:
        cleaned = re.sub(r"^[-\s*`]+|[-\s*`]+$", "", uncovered_body)
        if not cleaned:
            issues.append("未覆盖项")
    return issues


def check_report(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError(str(exc)) from exc
    segment, is_managed_v2 = _latest_managed_segment(text)
    found = report_fields(segment)
    missing = [FIELD_LABELS[name] for name in REQUIRED_FIELDS if not found[name]]
    unfilled = _managed_placeholder_issues(segment) if is_managed_v2 else []
    for label in unfilled:
        tag = f"未替换受管骨架占位符（{label}）"
        if tag not in missing:
            missing.append(tag)
    result: dict[str, Any] = {
        "status": "passed" if not missing else "failed",
        "checked": len(REQUIRED_FIELDS),
        "found": found,
        "missing": missing,
    }
    if unfilled:
        result["unfilled_placeholders"] = unfilled
    return result


def _git_status_lines(target: Path) -> list[str]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(target), "-c", "status.relativePaths=true", "status", "--short", "-uall", "--", "."],
            text=True, encoding="utf-8", errors="replace",
            capture_output=True, timeout=5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0:
        return []
    return [line.rstrip() for line in proc.stdout.splitlines() if line.strip()][:80]


def _extract_changed_paths(status_lines: list[str]) -> list[str]:
    paths: list[str] = []
    for line in status_lines:
        raw = line[3:].strip() if len(line) > 3 else line.strip()
        if " -> " in raw:
            raw = raw.split(" -> ", 1)[1].strip()
        raw = raw.strip('"')
        if not raw or raw.startswith(f"{REPORTS_DIR_RELATIVE}/"):
            continue
        if raw not in paths:
            paths.append(raw)
    return paths


def _summarize_packet(target: Path, packet_path: Path) -> dict[str, Any]:
    ref = packet_path.relative_to(target).as_posix() if packet_path.is_relative_to(target) else str(packet_path)
    info: dict[str, Any] = {"packet_ref": ref, "surface": None, "risk": None, "visual_verdict": None, "uncovered": []}
    if not packet_path.is_file():
        return info
    try:
        data = json.loads(packet_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return info
    if not isinstance(data, dict):
        return info
    info["surface"] = data.get("surface")
    info["risk"] = data.get("risk")
    ui = data.get("ui") if isinstance(data.get("ui"), dict) else {}
    vr = ui.get("visual_review") if isinstance(ui.get("visual_review"), dict) else {}
    if isinstance(vr.get("verdict"), str):
        info["visual_verdict"] = vr["verdict"]
    uncovered = data.get("uncovered")
    if isinstance(uncovered, list):
        info["uncovered"] = [str(item).strip() for item in uncovered if isinstance(item, str) and item.strip()]
    return info


def _render_report_skeleton(
    title_label: str, changed_files: list[str], packet_info: dict[str, Any] | None,
) -> str:
    path_lines = [f"- `{item}`" for item in changed_files] or ["- `<填写本次改动的文件路径>`"]
    runtime_lines: list[str] = []
    if packet_info:
        meta = f"（{packet_info['surface']} / {packet_info['risk']}）" if packet_info["surface"] else ""
        runtime_lines.append(f"- 证据包：`{packet_info['packet_ref']}`{meta}")
        if packet_info["visual_verdict"]:
            runtime_lines.append(f"- 独立视觉审查结论：`{packet_info['visual_verdict']}`")
        runtime_lines.append("- 前台/后台验证说明：<全程后台无头验证，前台持续时长 0 秒 / 或写明前台窗口与时长>")
    uncovered_lines = (
        [f"- {item}" for item in packet_info["uncovered"]]
        if (packet_info and packet_info["uncovered"])
        else ["- <无，或列出未覆盖范围与原因>"]
    )
    return "\n".join([
        REPORT_SKELETON_V2_MARKER,
        f"# 收尾记录：{title_label}",
        "", "## 改动路径", "", *path_lines,
        "", "## 验证命令与退出码", "",
        "- <填写实际执行的验证命令与退出码，例如：执行命令 -> 退出码 N>",
        *runtime_lines,
        "", "## 验证层级", "",
        "- <填写 focused_test / repository_full_test / local_runtime / package_or_install / real_device>",
        "", "## 未覆盖项", "", *uncovered_lines,
        "", "## 编码质量与复用自查", "",
        "- **是否引入重复逻辑及依据**：<否/是，说明复用了哪些既有实现>",
        "- **新增抽象各自的职责**：<无，或一句话说明每个新增抽象的职责>",
        "- **测试接缝与真实载荷自查**：<说明真实生产产物经哪条边界喂回消费端与独立预期；无跨层契约变动写“不适用”>",
        "- **产品伴生面联动自查**：<说明按哪条产品一致性规则横查了哪些伴生面及改/不改/待定结论；纯局部技术改动写“不适用”>",
        "",
    ])


def init_report_skeleton(
    target: Path,
    *,
    task: str | None = None,
    path: str | None = None,
    packet: str | None = None,
    force: bool = False,
    today: str | None = None,
) -> dict[str, Any]:
    """生成收尾报告骨架，自动预填 git 改动路径与可选运行态证据包摘要。"""
    target = Path(target).resolve()
    if path:
        raw = Path(path)
        dest = raw if raw.is_absolute() else target / raw
    elif task:
        slug = task.strip()
        if not _TASK_SLUG_RE.fullmatch(slug):
            raise ValueError("task 只能包含字母、数字、点、下划线和连字符，且不能包含路径分隔符")
        dest = target / REPORTS_DIR_RELATIVE / f"{today or datetime.date.today().isoformat()}-{slug}.md"
    else:
        raise ValueError("report init 需要提供 --task <任务名> 或 --path <报告路径>")
    if dest.exists() and not force:
        rel = dest.relative_to(target).as_posix() if dest.is_relative_to(target) else str(dest)
        raise FileExistsError(f"收尾报告已存在：{rel}（确认覆盖请加 --force）")
    changed_files = _extract_changed_paths(_git_status_lines(target))
    packet_info: dict[str, Any] | None = None
    if packet:
        raw_pkt = Path(packet)
        packet_info = _summarize_packet(target, raw_pkt if raw_pkt.is_absolute() else target / raw_pkt)
    atomic_write_text(dest, _render_report_skeleton((task or dest.stem).strip(), changed_files, packet_info))
    report_ref = dest.relative_to(target).as_posix() if dest.is_relative_to(target) else str(dest)
    closeout_pkt = f" --packet {packet_info['packet_ref']}" if packet_info else ""
    return {
        "status": "created",
        "report_ref": report_ref,
        "changed_files": changed_files,
        "packet_ref": packet_info["packet_ref"] if packet_info else None,
        "next_action": (
            f"补齐 {report_ref} 中的验证命令、退出码、验证层级与自查结论后，"
            f"运行 python3 scripts/harness.py report closeout --target . --path {report_ref}{closeout_pkt} --json 一键完成全部收尾校验"
        ),
    }


def _related_warning_needles(
    changed_files: list[str],
    *,
    report_ref: str,
    packet_ref: str | None,
) -> list[str]:
    needles: list[str] = []

    def _add(token: str) -> None:
        cleaned = token.strip().replace("\\", "/").lower()
        if cleaned and cleaned not in needles:
            needles.append(cleaned)

    for rel in changed_files:
        norm = rel.replace("\\", "/")
        _add(norm)
        if norm.startswith("docs/"):
            stem = Path(norm).stem.lower()
            if len(stem) >= 5 and stem not in _GENERIC_WARNING_STEMS:
                _add(stem)
    if packet_ref:
        norm_pkt = packet_ref.replace("\\", "/")
        _add(norm_pkt)
        parent = Path(norm_pkt).parent.as_posix()
        if parent and parent != ".":
            _add(parent)
            task_name = Path(norm_pkt).parent.name.lower()
            if len(task_name) >= 5 and task_name not in _GENERIC_WARNING_STEMS:
                _add(task_name)
    report_stem = _DATE_PREFIX_RE.sub("", Path(report_ref).stem).lower()
    if len(report_stem) >= 5 and report_stem not in _GENERIC_WARNING_STEMS:
        _add(report_stem)
    return needles


def _filter_related_warnings(
    warnings: list[str],
    changed_files: list[str],
    *,
    report_ref: str,
    packet_ref: str | None,
) -> list[str]:
    if not warnings:
        return []
    needles = _related_warning_needles(changed_files, report_ref=report_ref, packet_ref=packet_ref)
    if not needles:
        return []
    matched: list[str] = []
    for item in warnings:
        lowered = item.replace("\\", "/").lower()
        if any(needle in lowered for needle in needles):
            matched.append(item)
    return matched


def run_closeout_check(
    target: Path,
    report_path: Path,
    *,
    packet_path: Path | None = None,
    strict: bool = False,
    runtime_checker: Callable[[Path, Path], dict[str, Any]] | None = None,
    assets_checker: Callable[[Path, bool, bool], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """一键收尾总检：合并执行 report check、可选 runtime check、assets-check 与 git status 快照。"""
    target = Path(target).resolve()
    if not report_path.is_file():
        raise FileNotFoundError(f"收尾报告不存在：{report_path}")
    report_res = check_report(report_path)
    report_ref = report_path.relative_to(target).as_posix() if report_path.is_relative_to(target) else str(report_path)
    git_status = _git_status_lines(target)
    changed_files = _extract_changed_paths(git_status)
    checks: dict[str, Any] = {"report": report_res}
    failed: list[str] = []
    if report_res.get("status") != "passed":
        failed.append("report")
    packet_ref: str | None = None
    if packet_path is not None:
        if not packet_path.is_file():
            raise FileNotFoundError(f"运行态证据包不存在：{packet_path}")
        packet_ref = packet_path.relative_to(target).as_posix() if packet_path.is_relative_to(target) else str(packet_path)
        if runtime_checker is None:
            raise ValueError("缺少 runtime_checker")
        rt_res = runtime_checker(target, packet_path)
        checks["runtime"] = rt_res
        if rt_res.get("status") != "passed":
            failed.append("runtime")
    if assets_checker is not None:
        assets_res = assets_checker(target, not strict, strict)
        all_warnings = [item for item in assets_res.get("warnings", []) if isinstance(item, str)]
        checks["assets"] = {
            "status": assets_res.get("status"),
            "failures": assets_res.get("failures", []),
            "warning_summary": assets_res.get("warning_summary"),
            "related_warnings": _filter_related_warnings(
                all_warnings, changed_files, report_ref=report_ref, packet_ref=packet_ref,
            ),
            "warnings_preview": preview_warnings(all_warnings),
            "summary": assets_res.get("summary"),
        }
        if assets_res.get("status") != "passed":
            failed.append("assets")
    payload: dict[str, Any] = {
        "status": "passed" if not failed else "failed",
        "report_ref": report_ref,
        "packet_ref": packet_ref,
        "strict": bool(strict),
        "failed_checks": failed,
        "checks": checks,
        "git_status": git_status,
    }
    if failed:
        payload["next_action"] = f"修复 failed_checks（{', '.join(failed)}）中的失败项后重跑 report closeout"
    return payload


_REPORT_EPILOG = "\n".join((
    "收尾记录约定路径：.docs-harness/reports/<YYYY-MM-DD>-<任务名>.md（同一任务多次收尾追加到同一文件）。",
    "推荐两步收尾：1) report init --task <任务名> [--packet <证据包>] 自动预填改动路径与证据包摘要；2) 补齐命令与退出码后跑 report closeout --path <报告> [--packet <证据包>] [--strict] 一键总检。",
    "5 项必填字段：改动路径、验证命令与退出码、验证层级（focused_test / repository_full_test / local_runtime / package_or_install / real_device）、未覆盖项。",
    "受管 v2 骨架（report init 生成）禁止保留未替换的占位符，须如实填写测试接缝与产品伴生面联动自查。",
    "运行态任务另写证据包路径、runtime check 退出码与前台/后台验证说明（前台例外须注明显示内容与持续时长）。",
))


def add_report_parser(commands: argparse._SubParsersAction) -> None:
    parser = commands.add_parser(
        "report",
        help="收尾记录骨架预填（init）、字段校验（check）与一键收尾总检（closeout）",
        epilog=_REPORT_EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("action", choices=("init", "check", "closeout"))
    parser.add_argument("--target", default=".")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--path", help="收尾报告路径，相对 target 解析（check/closeout 必填，init 可选）")
    parser.add_argument("--task", help="init 专用：任务短名，用于生成 .docs-harness/reports/<YYYY-MM-DD>-<task>.md")
    parser.add_argument("--packet", help="init/closeout 可选：关联运行态证据包路径（自动预填摘要或联动 runtime check）")
    parser.add_argument("--force", action="store_true", help="init 专用：允许覆盖已存在的收尾报告")
    parser.add_argument("--strict", action="store_true", help="closeout 专用：联动 assets-check --strict（默认 --fast）")


def run_report_command(
    args: argparse.Namespace,
    safe_target: Callable[[str], Path],
    error_type: type[Exception],
    *,
    runtime_checker: Callable[[Path, Path], dict[str, Any]],
    assets_checker: Callable[[Path, bool, bool], dict[str, Any]],
) -> tuple[int, dict[str, Any]]:
    """report init/check/closeout 的 CLI 分发器。"""
    target = safe_target(args.target)
    if args.action == "init":
        try:
            return 0, init_report_skeleton(
                target, task=args.task, path=args.path, packet=args.packet, force=bool(args.force),
            )
        except FileExistsError as exc:
            raise error_type(str(exc), code="report_exists", next_action="确认覆盖时加 --force，或直接编辑既有报告") from exc
        except ValueError as exc:
            raise error_type(str(exc), code="report_init_invalid", next_action="传入 --task <任务名> 或 --path <报告路径>") from exc
    if not args.path:
        raise error_type(
            f"report {args.action} 缺少必填参数：--path",
            code="report_missing_path",
            next_action="传 --path .docs-harness/reports/<YYYY-MM-DD>-<任务名>.md",
        )
    raw = Path(args.path)
    path = raw if raw.is_absolute() else target / raw
    if args.action == "closeout":
        raw_pkt = Path(args.packet) if args.packet else None
        pkt_path = (raw_pkt if raw_pkt.is_absolute() else target / raw_pkt) if raw_pkt else None
        try:
            payload = run_closeout_check(
                target, path, packet_path=pkt_path, strict=bool(args.strict),
                runtime_checker=runtime_checker, assets_checker=assets_checker,
            )
        except FileNotFoundError as exc:
            code = "runtime_packet_missing" if "证据包" in str(exc) else "report_missing"
            raise error_type(str(exc), code=code, next_action="检查 --path 与 --packet 路径后重试") from exc
        except ValueError as exc:
            raise error_type(f"收尾总检失败：{exc}", code="report_unreadable") from exc
        return (0 if payload["status"] == "passed" else 1), payload
    if not path.is_file():
        raise error_type(
            f"收尾报告不存在：{args.path}",
            code="report_missing",
            next_action="传 --path .docs-harness/reports/<YYYY-MM-DD>-<任务名>.md",
        )
    try:
        payload = check_report(path)
    except ValueError as exc:
        raise error_type(f"收尾报告无法读取：{args.path}：{exc}", code="report_unreadable") from exc
    payload["report_ref"] = path.relative_to(target).as_posix() if path.is_relative_to(target) else str(path)
    if payload["missing"]:
        payload["next_action"] = "补齐 missing 字段后重跑 report check；字段名见 FIELD_LABELS"
    return (0 if payload["status"] == "passed" else 1), payload
