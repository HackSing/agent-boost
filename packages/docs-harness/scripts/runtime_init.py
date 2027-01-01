"""运行态证据包骨架生成（runtime init）：所有字段严格派生自 runtime_packet 常量。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from design_style_brief import (
    build_frontend_design_brief,
    discover_capture_setup,
    discover_design_token_files,
    frontend_design_brief_relpath,
    is_visual_asset_style,
    resolve_style_profile,
)
from managed_assets import atomic_write_json, atomic_write_text
from runtime_check import RUNTIME_VERIFICATION_COMMITTED, RUNTIME_VERIFICATION_RELATIVE
from runtime_packet import (
    PROBE_INTENTS,
    RISK_LEVELS,
    RUNTIME_PACKET_SCHEMA,
    SEVERITIES,
    SURFACES,
    TASK_PATTERN,
    UI_CHECK_KEYS,
    UI_SURFACES,
    VIEWPORT_THEMES,
    is_simple_ui,
    required_data_for,
    required_states_for,
    ui_check_groups_for,
)
from visual_review import (
    build_prototype_visual_review_prompt,
    build_visual_director_prompt,
    build_visual_review_skeleton,
    prototype_review_prompt_relpath,
    visual_director_prompt_relpath,
)

_DEFAULT_VIEWPORTS: dict[str, tuple[tuple[str, str, str | None], tuple[str, str, str | None]]] = {
    "mobile_ui": (("default-light", "411x914", "light"), ("narrow-light", "320x914", "light")),
    "web_ui": (("desktop", "1440x900", None), ("mobile", "390x844", None)),
    "desktop_ui": (("standard", "1440x900", None), ("compact", "1024x768", None)),
}
_STYLE_VIEWPORTS: dict[str, tuple[tuple[str, str, str | None], tuple[str, str, str | None]]] = {
    "cover_editorial": (("full-res", "1600x640", None), ("thumb-400", "400x160", None)),
    "illustration_asset": (("full-light", "1200x900", "light"), ("compact-dark", "400x300", "dark")),
}


def _validate_acceptance_ref_format(acceptance_ref: str) -> str:
    raw = acceptance_ref.strip()
    if not raw or "\\" in raw:
        raise ValueError("acceptance_ref 必须是 docs/acceptance/<name>.json 相对路径")
    rel = Path(raw)
    if rel.is_absolute() or ".." in rel.parts or rel.parent.as_posix() != "docs/acceptance" or rel.suffix != ".json":
        raise ValueError("acceptance_ref 必须指向 docs/acceptance/<name>.json（活跃验收资产）")
    return rel.as_posix()


def _build_environment(mock: bool) -> dict[str, Any]:
    env: dict[str, Any] = {
        "description": "<填写运行环境：操作系统、运行时/框架版本、设备或模拟器规格（至少 20 字）>",
        "start_command": "<填写实际启动或执行命令（至少 10 字）>",
        "data_setup": "<填写测试数据或夹具准备方式（至少 10 字）>",
        "mock": bool(mock),
    }
    if mock:
        env["mock_rationale"] = "<mock=true 时必填：说明为何使用 mock 而不是真实外部依赖（至少 20 字）>"
        env["mock_limitations"] = "<mock=true 时必填：说明哪些跨层接缝或外部边界未真实执行、mock 无法证明哪些行为（至少 20 字）>"
    return env


def _build_flows(risk: str, acceptance_ref: str | None) -> list[dict[str, Any]]:
    count = 2 if risk == "complex" else 1
    flows: list[dict[str, Any]] = []
    for idx in range(1, count + 1):
        steps = ["<步骤 1：具体操作>", "<步骤 2：触发并查看结果>"] if risk == "complex" else ["<步骤 1：具体操作并查看结果>"]
        flow: dict[str, Any] = {
            "name": f"flow-{idx}",
            "steps": steps,
            "expected": f"<流程 {idx} 预期结果（至少 8 字）>",
            "observed": f"<流程 {idx} 实际观察到的现象（至少 12 字，不可照抄 expected）>",
            "evidence_refs": ["evidence/run.log"],
        }
        if acceptance_ref:
            flow["criterion_id"] = f"<填入 {acceptance_ref} 中的 criterion_id>"
        flows.append(flow)
    return flows


def _build_states(surface: str, risk: str) -> list[dict[str, Any]]:
    states: list[dict[str, Any]] = []
    for group in required_states_for(surface, risk):
        name = group[0]
        choice_hint = f"（可选其一：{'/'.join(group)}；不适用时设 applicable=false、expected=null、observed=null、evidence_refs=[] 并填 reason）" if len(group) > 1 else ""
        states.append({
            "name": name,
            "applicable": True,
            "expected": f"<状态 {name} 预期行为{choice_hint}>",
            "observed": f"<状态 {name} 实际观察现象（至少 12 字，不可照抄 expected）>",
            "evidence_refs": ["evidence/run.log"],
            "reason": None,
        })
    return states


def _build_data(surface: str, risk: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for group in required_data_for(surface, risk):
        scenario = group[0]
        choice_hint = f"（可选其一：{'/'.join(group)}）" if len(group) > 1 else ""
        if scenario == "realistic" and surface != "install":
            input_hint = f"<填写 {scenario} 场景测试输入：优先用生产方真实完整产物经实际边界传递，避免手写残缺字段{choice_hint}>"
        else:
            input_hint = f"<填写 {scenario} 场景测试输入{choice_hint}>"
        items.append({
            "scenario": scenario,
            "input": input_hint,
            "expected": f"<场景 {scenario} 预期输出（至少 8 字）>",
            "observed": f"<场景 {scenario} 实际输出或界面现象（至少 12 字，不可照抄 expected）>",
            "evidence_refs": ["evidence/run.log"],
        })
    return items


def _build_ui(
    surface: str,
    risk: str,
    *,
    style_id: str = "",
    token_files: list[str] | None = None,
) -> dict[str, Any]:
    if surface not in UI_SURFACES:
        return {"applicable": False, "reason": f"<说明为何 {surface} 任务不涉及可视化界面验证（至少 12 字）>"}
    simple_ui = is_simple_ui(surface, risk)
    defaults = _STYLE_VIEWPORTS.get(style_id) or _DEFAULT_VIEWPORTS[surface]
    selected = defaults[:1] if simple_ui else defaults
    viewports: list[dict[str, Any]] = []
    ui_refs: list[str] = []
    for idx, (vp_name, vp_size, vp_theme) in enumerate(selected, start=1):
        img_ref = f"evidence/{vp_name}.png" if style_id in _STYLE_VIEWPORTS else f"evidence/viewport-{idx}.png"
        ui_refs.append(img_ref)
        entry: dict[str, Any] = {"name": vp_name, "size": vp_size, "evidence_refs": [img_ref]}
        if vp_theme is not None:
            entry["theme"] = vp_theme
        viewports.append(entry)
    ui: dict[str, Any] = {"applicable": True, "reason": None, "viewports": viewports}
    for group in ui_check_groups_for(risk):
        ui[group] = {
            sub_key: f"<填写 {group}.{sub_key} 实际检查观察（至少 12 字，禁填正常/通过）>"
            for sub_key in UI_CHECK_KEYS[group]
        }
    ui["evidence_refs"] = ui_refs
    if not simple_ui:
        ui["visual_review"] = build_visual_review_skeleton(
            ui_refs,
            style_id=style_id or "web_app",
            token_files=token_files,
        )
    return ui


def _build_probes(surface: str, risk: str) -> list[dict[str, Any]]:
    intents_doc = "|".join(PROBE_INTENTS)
    if surface in UI_SURFACES and risk == "complex":
        specs = (("invalid-input-probe", "invalid", "invalid/edge/abuse"), ("recovery-probe", "recovery", "recovery/permission"))
    elif risk == "complex":
        specs = (("edge-probe", "edge", intents_doc), ("invalid-probe", "invalid", intents_doc))
    else:
        specs = (("edge-probe", "edge", intents_doc),)
    return [
        {
            "name": name,
            "intent": intent,
            "result": f"<填写 {name} 探测结果（intent 可选 {hint}，至少 12 字）>",
            "evidence_refs": ["evidence/run.log"],
        }
        for name, intent, hint in specs
    ]


def build_packet_skeleton(
    task: str,
    surface: str,
    risk: str,
    *,
    mock: bool = False,
    acceptance_ref: str | None = None,
    style: str | None = None,
    token_files: list[str] | None = None,
) -> dict[str, Any]:
    if not isinstance(task, str) or not TASK_PATTERN.fullmatch(task):
        raise ValueError("task 必须是小写 slug，只能包含字母、数字、点、下划线和连字符")
    if surface not in SURFACES:
        raise ValueError("surface 仅接受 " + "/".join(SURFACES))
    if risk not in RISK_LEVELS:
        raise ValueError("risk 仅接受 " + "/".join(RISK_LEVELS))
    style_id = resolve_style_profile(Path("."), surface, style)
    normalized_ref = _validate_acceptance_ref_format(acceptance_ref) if acceptance_ref else None
    if normalized_ref and is_simple_ui(surface, risk):
        raise ValueError("关联 acceptance_ref 的 UI 运行态证据必须使用 risk=complex")
    severities_doc = "|".join(SEVERITIES)
    iteration: dict[str, Any] = {
        "pass": 1,
        "status": "passed",
        "summary": "<填写第 1 轮走查摘要（至少 12 字；status 仅接受 passed|failed）>",
        "evidence_refs": ["evidence/run.log"],
    }
    if normalized_ref:
        iteration["deploy_ref"] = "<填写构建或部署标识（live_e2e 必填，至少 4 字）>"
    packet: dict[str, Any] = {
        "schema_version": RUNTIME_PACKET_SCHEMA,
        "task": task,
        "surface": surface,
        "risk": risk,
    }
    if normalized_ref:
        packet["acceptance_ref"] = normalized_ref
    packet.update({
        "environment": _build_environment(mock),
        "flows": _build_flows(risk, normalized_ref),
        "states": _build_states(surface, risk),
        "data": _build_data(surface, risk),
        "ui": _build_ui(surface, risk, style_id=style_id, token_files=token_files),
        "probes": _build_probes(surface, risk),
        "defects": [],
        "no_defect_rationale": (
            f"<无缺陷时必填（至少 30 字）：说明经哪些探测仍未发现问题；"
            f"若有 defects（severity 仅接受 {severities_doc}），须将本字段设为 null 且在 iterations 中保留失败轮与修复后终轮 passed>"
        ),
        "iterations": [iteration],
        "uncovered": [],
        "conclusion": "<填写运行态验证总结论与遗留风险说明（至少 20 字）>",
    })
    return packet


def _write_complex_ui_prompts(
    target: Path,
    *,
    task: str,
    surface: str,
    style_id: str,
    token_files: list[str],
    packet_ref: str,
    evidence_rel: str,
    brief_ref: str,
    prompt_ref: str,
    proto_prompt_ref: str | None,
    viewports: list[dict[str, Any]],
    payload: dict[str, Any],
) -> None:
    atomic_write_text(
        target / prompt_ref,
        build_visual_director_prompt(
            task=task, surface=surface, packet_ref=packet_ref,
            viewports=viewports, style_id=style_id, token_files=token_files,
        ),
    )
    payload["visual_review_prompt_ref"] = prompt_ref
    if proto_prompt_ref:
        atomic_write_text(
            target / proto_prompt_ref,
            build_prototype_visual_review_prompt(
                task=task, surface=surface,
                viewports=viewports, style_id=style_id, token_files=token_files,
            ),
        )
        payload["prototype_review_prompt_ref"] = proto_prompt_ref
    bleed_opt = " --check-bleed" if is_visual_asset_style(style_id) else ""
    proto_step = (
        f"出可点击原型 `.docs-harness/views/{task}-prototype.html` 后，呈交用户前须先无头双视口截图、跑 `runtime inspect` 并按 {proto_prompt_ref} 过「产品视觉总监」预审修清 P0/P1；"
        if proto_prompt_ref
        else ""
    )
    payload["next_action"] = (
        f"动工前先阅读 {brief_ref} 锁定 {style_id} 风格与项目设计 Token；{proto_step}"
        f"完工截齐 {evidence_rel}/ 双图后先运行 runtime inspect{bleed_opt}（0.3 秒像素体检），"
        f"再将体检摘要贴入 {prompt_ref} 委派轻量快速档只读子智能体执行「产品视觉总监」盲审并原样写入 ui.visual_review，"
        f"最后用 report init --task {task} --packet {packet_ref} 预填收尾记录并运行 report closeout --path <报告> --packet {packet_ref} --json 一键总检"
    )


def _write_ui_prompts(
    target: Path,
    task: str,
    surface: str,
    risk: str,
    style_id: str,
    token_files: list[str],
    capture_setup: dict[str, list[str]],
    packet_ref: str,
    evidence_rel: str,
    viewports: list[dict[str, Any]],
    payload: dict[str, Any],
) -> None:
    brief_ref = frontend_design_brief_relpath(task)
    brief_path = target / brief_ref
    brief_path.parent.mkdir(parents=True, exist_ok=True)
    complex_ui = not is_simple_ui(surface, risk)
    prompt_ref = visual_director_prompt_relpath(task) if complex_ui else None
    proto_prompt_ref = (
        prototype_review_prompt_relpath(task)
        if (complex_ui and not is_visual_asset_style(style_id))
        else None
    )
    atomic_write_text(
        brief_path,
        build_frontend_design_brief(
            task=task, surface=surface, style_id=style_id,
            token_files=token_files, packet_ref=packet_ref,
            visual_prompt_ref=prompt_ref, proto_prompt_ref=proto_prompt_ref,
            capture_setup=capture_setup,
        ),
    )
    payload["style_profile"] = style_id
    payload["detected_token_files"] = token_files
    payload["detected_capture_setup"] = capture_setup
    payload["design_brief_ref"] = brief_ref
    if complex_ui and prompt_ref:
        _write_complex_ui_prompts(
            target, task=task, surface=surface, style_id=style_id, token_files=token_files,
            packet_ref=packet_ref, evidence_rel=evidence_rel, brief_ref=brief_ref,
            prompt_ref=prompt_ref, proto_prompt_ref=proto_prompt_ref,
            viewports=viewports, payload=payload,
        )
    else:
        payload["next_action"] = (
            f"动工前先阅读 {brief_ref} 对齐 {style_id} 端风格、项目设计 Token 与既有截图底座；"
            f"补齐精炼真实观察与 {evidence_rel}/ 截图后，用 report init --task {task} --packet {packet_ref} 预填收尾记录并运行 "
            f"report closeout --path <报告> --packet {packet_ref} --json 一键完成运行态与收尾总检"
        )


def init_runtime_packet(
    target: Path,
    task: str,
    surface: str,
    risk: str,
    *,
    mock: bool = False,
    acceptance_ref: str | None = None,
    style: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    target = Path(target).resolve()
    style_id = resolve_style_profile(target, surface, style) if surface in SURFACES else ""
    token_files = discover_design_token_files(target) if surface in UI_SURFACES else []
    capture_setup = (
        discover_capture_setup(target)
        if (surface in UI_SURFACES and not is_visual_asset_style(style_id))
        else {"helpers": [], "examples": [], "env_vars": []}
    )
    packet = build_packet_skeleton(
        task, surface, risk,
        mock=mock, acceptance_ref=acceptance_ref,
        style=style_id or style, token_files=token_files,
    )
    root_rel = RUNTIME_VERIFICATION_COMMITTED if risk == "complex" else RUNTIME_VERIFICATION_RELATIVE
    root_kind = "committed" if risk == "complex" else "local"
    packet_dir = target / root_rel / task
    packet_path = packet_dir / "packet.json"
    if packet_path.exists() and not force:
        raise FileExistsError(f"运行态证据包已存在：{(Path(root_rel) / task / 'packet.json').as_posix()}")
    evidence_dir = packet_dir / "evidence"
    evidence_dir.mkdir(parents=True, exist_ok=True)
    atomic_write_json(packet_path, packet)
    packet_ref = packet_path.relative_to(target).as_posix()
    evidence_rel = evidence_dir.relative_to(target).as_posix()
    payload: dict[str, Any] = {
        "status": "created",
        "packet_ref": packet_ref,
        "evidence_dir": evidence_rel,
        "root_kind": root_kind,
        "surface": surface,
        "risk": risk,
        "constraints": {
            "iterations_status": ["passed", "failed"],
            "defects_severity": list(SEVERITIES),
            "viewport_themes": list(VIEWPORT_THEMES),
            "no_defect_rationale": "有 defects 时必须为 null；无 defects 时必填 >=30 字",
        },
    }
    if surface in UI_SURFACES:
        _write_ui_prompts(
            target, task, surface, risk, style_id, token_files, capture_setup,
            packet_ref, evidence_rel, packet["ui"]["viewports"], payload,
        )
    else:
        payload["next_action"] = (
            f"补齐真实观察与 {evidence_rel}/ 下的证据文件后，用 report init --task {task} --packet {packet_ref} 预填收尾记录并运行 "
            f"python3 scripts/harness.py report closeout --target . --path <报告> --packet {packet_ref} --json 一键总检"
        )
    return payload
