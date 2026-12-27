"""产品视觉总监只读子智能体预设盲审任务书（含分端设计风格与项目设计 Token 审查）与硬校验。"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

from design_style_brief import (
    VISUAL_STYLE_IDS,
    VISUAL_STYLE_PROFILES,
    format_token_guidance_lines,
    is_visual_asset_style,
)
from runtime_packet import (
    PacketContext,
    normalize,
    object_field,
    required_fields,
    text,
    text_list,
)

VISUAL_DIRECTOR_PROMPT_DIR = ".docs-harness/inputs"
VISUAL_REVIEW_DIMENSION_SPECS: tuple[tuple[str, str, str], ...] = (
    (
        "hierarchy",
        "首屏主次层级",
        "3 秒内必须看清唯一首屏主视觉焦点与唯一主行动点（Primary CTA）；多按钮同等高亮抢戏、或出现多块等大等重卡片墙平铺且无主从面积差与渐进披露 → 记 P0/P1 打回",
    ),
    (
        "spacing",
        "间距与对齐",
        "文字或控件贴容器边缘缺呼吸留白、同级间距忽大忽小、图标与文字基线歪斜或内边距失衡 → 记 P1 打回",
    ),
    (
        "contrast",
        "配色与对比度",
        "浅底浅灰字/深底暗字发虚难辨、大面积高饱和警告色刺眼或明暗主题底色与控件混搭割裂 → 记 P0/P1 打回",
    ),
    (
        "interaction",
        "交互与状态反馈",
        "可点击元素无视觉区分、输入框/焦点无边界反馈、空状态只留白无下一步引导或加载/报错态断裂 → 记 P1 打回",
    ),
    (
        "copy",
        "纯用户语言文案",
        "出现开发者黑话（英文异常名/错误码/字段名/CLI 参数/内部术语）或报错不给下一步操作 → 记 P0 打回；出现解释性/防御性文案墙（超过 2 行的功能自述、免责提示、“注：/演示数据”等元话术塞满界面） → 记 P1 打回",
    ),
    (
        "responsive",
        "跨尺寸响应式溢出",
        "窄屏/小视口文字截断丢信息、按钮挤叠错位、横向意外溢出裁切，或宽屏拉成细长条/大片死白 → 直接记 P0 打回",
    ),
)
VISUAL_ASSET_DIMENSION_SPECS: tuple[tuple[str, str, str], ...] = (
    (
        "hierarchy",
        "首屏主视觉与焦点层级",
        "0.3 秒内必须看清唯一主视觉焦点与主标题；多焦点同等抢戏、信息堆成说明书或主标被底图淹没 → 记 P0/P1 打回",
    ),
    (
        "spacing",
        "构图留白与安全出血",
        "主体或文字贴死四边无安全出血区（<8%）、文图安全沟槽挤压碰撞或版面重心严重失衡 → 记 P0/P1 打回",
    ),
    (
        "contrast",
        "工艺质感与配色克制",
        "明显退化成廉价简笔画/油腻 AI 塑料感、存在肉眼可见的拼接缝/边缘漏底、或配色超 3 色杂乱发花 → 记 P0/P1 打回",
    ),
    (
        "interaction",
        "AI 纯净度与零畸变伪字",
        "插画/底板中出现 AI 乱码伪文字、明显器械/解剖结构畸变、或带突兀纯白硬矩形贴片 → 直接记 P0 打回",
    ),
    (
        "copy",
        "文案钩子与混排精度",
        "出现错字/缺字/单字孤行/开发者黑话/AI 拼盘综述腔，或中英数混排字重明显失衡、基线严重歪斜 → 记 P0/P1 打回",
    ),
    (
        "responsive",
        "400px 缩略图与多场景适配",
        "缩至 400px 信息流小图后主标糊团难辨、副标发虚看不清，或在亮/暗承载容器下明显割裂 → 直接记 P0 打回",
    ),
)
VISUAL_REVIEW_DIMENSIONS: tuple[str, ...] = tuple(key for key, _, _ in VISUAL_REVIEW_DIMENSION_SPECS)
VISUAL_REVIEW_DIMENSION_LABELS: dict[str, str] = {key: label for key, label, _ in VISUAL_REVIEW_DIMENSION_SPECS}


def dimension_specs_for_style(style_id: str) -> tuple[tuple[str, str, str], ...]:
    return VISUAL_ASSET_DIMENSION_SPECS if is_visual_asset_style(style_id) else VISUAL_REVIEW_DIMENSION_SPECS
VISUAL_REVIEW_FIELDS: tuple[str, ...] = (
    "reviewer",
    "verdict",
    "style_profile",
    "reviewed_screenshots",
    "screenshot_observations",
    "dimension_checks",
    "token_compliance",
    "findings",
    "fallback_reason",
)
VISUAL_REVIEW_REQUIRED_FIELDS: tuple[str, ...] = ("reviewer", "verdict", "reviewed_screenshots", "findings")
VISUAL_REVIEW_V2_REQUIRED_FIELDS: tuple[str, ...] = (
    "style_profile",
    "screenshot_observations",
    "dimension_checks",
    "token_compliance",
)
VISUAL_REVIEWERS: tuple[str, ...] = ("product_visual_director_subagent", "fallback_self")
VISUAL_REVIEW_VERDICTS: tuple[str, ...] = ("approved", "changes_requested")
VISUAL_REVIEW_MAX_ROUNDS = 3

_PROMPT_BLIND_INTRO = (
    "你是一位挑剔的一线消费级**产品视觉总监**（以 Apple HIG / Material Design 3 / Linear / Dribbble 一流作品为基线），"
    "不是替开发背书的“夸夸群”。默认假设当前界面存在跨端风格串味、脱离项目设计 Token 的野生样式、层级失焦或窄屏挤爆问题，"
    "你的职责是用真实用户第一眼视角与项目既有设计系统双重标准挑出所有瑕疵。"
)
_PROMPT_IRON_RULES = (
    "1. 你必须亲自调用读图工具逐张打开并审视下方全部待审图片，并按需只读查阅下方列出的项目设计 Token 文件；严禁不读图凭空臆测。\n"
    "2. 若任何截图文件不存在、全白/全黑、停留在未加载完的空白骨架、关键区域被窗口裁切或两张视口图画面完全相同，"
    "**立即输出 `verdict: \"changes_requested\"` 并在 `findings` 记 `P0` 打回**，严禁脑补未截到的区域正常。\n"
    "3. **【纯看图禁脚本提速铁律】只允许调用读图工具查看图片及只读查阅 Token 文件，严禁在终端编写或执行任何 Python/shell 像素测量脚本**；"
    "确定性分辨率、空白屏、漏底与出血留白直接以「本地 0.3 秒图片体检摘要」为准，单轮控制在 1–2 次工具调用内快速给出精准裁决。\n"
    "4. **【二审/三审增量复核铁律】收到同会话后续复审消息时，仅重读本轮明确列出的已修改截图并复核上轮 `P0/P1` 项；"
    "未改动截图直接沿用上轮已读结论，严禁重复重读全部未改图片。**"
)


def visual_director_prompt_relpath(task: str) -> str:
    return f"{VISUAL_DIRECTOR_PROMPT_DIR}/{task}-visual-director-prompt.md"


def prototype_review_prompt_relpath(task: str) -> str:
    return f"{VISUAL_DIRECTOR_PROMPT_DIR}/{task}-prototype-review-prompt.md"


def prototype_shots_relpath(task: str) -> str:
    return f".docs-harness/views/{task}-prototype-shots"


def build_visual_review_skeleton(
    ui_refs: list[str],
    *,
    style_id: str = "web_app",
    token_files: list[str] | None = None,
) -> dict[str, Any]:
    token_hint = "、".join((token_files or [])[:3]) if token_files else "项目样式入口统一 Token"
    obs_hint = (
        "画面主视觉构图、核心大字与插画/装饰元素位置"
        if is_visual_asset_style(style_id)
        else "顶栏/主内容区布局、关键可见文案与主按钮位置"
    )
    observations = {
        ref: f"<逐图画面复述：客观写出 {ref} 实际看到的{obs_hint}（至少 16 字，禁复制同句）>"
        for ref in ui_refs
    }
    dims_spec = dimension_specs_for_style(style_id)
    dimensions = {
        key: f"<{label}具体核查观察与放行/整改依据（至少 12 字，禁填正常/通过或跨维度复制）>"
        for key, label, _ in dims_spec
    }
    return {
        "reviewer": "product_visual_director_subagent",
        "verdict": "approved",
        "style_profile": style_id,
        "reviewed_screenshots": list(ui_refs),
        "screenshot_observations": observations,
        "dimension_checks": dimensions,
        "token_compliance": f"<对照 {style_id} 端风格禁区与项目设计 Token（{token_hint}）的色彩/圆角/字号/间距一致性核查结论（至少 16 字）>",
        "findings": [
            "<产品视觉总监 P0/P1/P2 分级结论或修复闭环记录（至少 12 字）；无多模态子智能体时改 reviewer=fallback_self 并填 fallback_reason>"
        ],
    }


def _format_viewport_lines(
    shot_prefix: str,
    viewports: list[dict[str, Any]],
    *,
    prototype: bool = False,
) -> tuple[list[str], list[str], list[str]]:
    bullet_lines: list[str] = []
    evidence_refs: list[str] = []
    viewport_sizes: list[str] = []
    for idx, vp in enumerate(viewports, start=1):
        name = str(vp.get("name", f"viewport-{idx}"))
        size = str(vp.get("size", "unknown"))
        theme = f" / theme={vp['theme']}" if vp.get("theme") else ""
        if prototype:
            ref = f"viewport-{idx}.png"
            full_rel = f"{shot_prefix}/{ref}"
            bullet_lines.append(f"- 原型视口 {idx} `{name}`（`{size}`{theme}）：`{full_rel}`（复核引用键：`{ref}`）")
        else:
            refs = vp.get("evidence_refs") if isinstance(vp.get("evidence_refs"), list) else []
            ref = str(refs[0]) if refs else f"evidence/viewport-{idx}.png"
            full_rel = f"{shot_prefix}/{ref}" if shot_prefix else ref
            bullet_lines.append(f"- 视口 {idx} `{name}`（`{size}`{theme}）：`{full_rel}`（证据包内引用键：`{ref}`）")
        evidence_refs.append(ref)
        viewport_sizes.append(size)
    return bullet_lines, evidence_refs, viewport_sizes


def _prompt_caller_header(
    task: str,
    shot_dir_rel: str,
    target_ref: str,
    *,
    style_id: str = "web_app",
    evidence_refs: list[str] | None = None,
    viewport_sizes: list[str] | None = None,
    prototype: bool = False,
) -> list[str]:
    refs = list(evidence_refs or (["viewport-1.png", "viewport-2.png"] if prototype else ["evidence/viewport-1.png", "evidence/viewport-2.png"]))
    sizes = list(viewport_sizes or [])
    img_flags = " ".join(f"--image {shot_dir_rel}/{ref}" for ref in refs)
    size_flags = (
        " " + " ".join(f"--expected-size {sz}" for sz in sizes)
        if sizes and len(sizes) == len(refs) and all("x" in sz for sz in sizes)
        else ""
    )
    bleed_flag = " --check-bleed" if (not prototype and is_visual_asset_style(style_id)) else ""
    if prototype:
        title = f"# 「产品视觉总监」交互原型交付前盲审任务书（{task}）"
        step1 = (
            f"> 1. 先在后台无头渲染 `.docs-harness/views/{task}-prototype.html`（优先 `airweb` 无头模式，禁弹窗抢焦点），"
            f"截取桌面/移动双视口及关键状态图保存到 `{shot_dir_rel}/`。"
        )
        step5 = (
            f"> 5. **修清 P0/P1 再呈交用户**：若裁决为 `changes_requested`，须对原型走局部补丁修复（禁整写）、重截改动图并复用同一视觉总监会话"
            f"（`send_message`）增量复核至 `approved`（最多 {VISUAL_REVIEW_MAX_ROUNDS} 轮）；**严禁未审先交粗糙初稿给用户**。"
        )
    else:
        title = f"# 「产品视觉总监」独立视觉审查任务书（{task}）"
        step1 = (
            f"> 1. 先在后台完成隐藏窗口/无头模拟器/2× 渲染截图，保存到 `{shot_dir_rel}/`"
            "（若重命名了截图文件，请同步替换下方视口路径与 JSON 键）。"
        )
        step5 = (
            f"> 5. **增量复审复用原会话**：若裁决为 `changes_requested`，主智能体修复并重截后**必须复用同一视觉总监子智能体**（如 `send_message`）"
            f"仅重读改动图并增量复核上轮 `P0/P1` 项（最多 {VISUAL_REVIEW_MAX_ROUNDS} 轮，纯主观审美分歧交用户拍板），严禁重开新会话从头全审或篡改裁决；"
            f"通过后原样写入 `{target_ref}` 的 `ui.visual_review`。"
        )
    return [
        title,
        "",
        "> **主智能体委派使用规范（禁止删改下方审查红线）**：",
        step1,
        f"> 2. **送审前先跑 0.3 秒本地图片体检**：运行 `python3 scripts/harness.py runtime inspect --target . {img_flags}{size_flags}{bleed_flag} --json`，"
        "若报 `blank_or_solid`/`dimension_mismatch`/`duplicate_image` 立即原地修复；通过后将 `summary_lines` 贴入下方 `【本地 0.3 秒图片体检摘要】`。",
        "> 3. 仅将下方 `【用户场景与页面目标】` 替换为 1–2 句纯业务目标；"
        "**严禁**夹带代码实现细节、自我辩解或“样式已调好请确认通过”等诱导语。",
        "> 4. **默认走轻量快速多模态档**：调用宿主内置只读多模态子智能体（如 Antigravity 的 "
        "`invoke_subagent(TypeName=\"research\", Role=\"产品视觉总监\", Model=\"flash\", ...)`，禁止新建自定义 Agent 配置；"
        "仅极复杂多图美学争议时才升级主模型），将分割线以下正文**原封不动**作为任务书传入。",
        step5,
        "",
        "---",
        "",
    ]


def _style_and_token_section(style_id: str, token_files: list[str]) -> list[str]:
    profile = VISUAL_STYLE_PROFILES[style_id]
    dna_lines = [f"  - {line}。" for line in profile.design_dna]
    ban_lines = [f"  - **违和一票否决**：{line}。" for line in profile.anti_patterns]
    token_lines = format_token_guidance_lines(token_files, for_reviewer=True)
    return [
        "## 第二步：分端设计风格与项目设计 Token 对齐核查（`style_profile` & `token_compliance`）",
        "",
        f"- **目标设计风格**：`{profile.id}` — **{profile.label}**（适用：{profile.scenarios}）",
        "- **必须体现的端风格正向基因**：",
        *dna_lines,
        "- **跨端串味与廉价感禁区（命中任一条直接记 `P0/P1` 打回）**：",
        *ban_lines,
        *token_lines,
        "",
    ]


def _build_blind_review_output_example(
    style_id: str,
    refs: list[str],
    dims_spec: tuple[tuple[str, str, str], ...],
) -> dict[str, Any]:
    return {
        "reviewer": "product_visual_director_subagent",
        "verdict": "approved 或 changes_requested（存在任一 P0/P1 必须填 changes_requested）",
        "style_profile": style_id,
        "reviewed_screenshots": refs,
        "screenshot_observations": {
            ref: "<写出该截图中实际看到的布局分区、核心文字与主视觉具体位置，>=16字，不同图片不得重复>"
            for ref in refs
        },
        "dimension_checks": {
            key: f"<{label}肉眼所见元素表现与判定依据，>=12字，六维不得重复>"
            for key, label, _ in dims_spec
        },
        "token_compliance": f"<写出对照 {style_id} 风格禁区与项目设计 Token 文件抽查色彩/圆角/字号/间距一致性的具体结论，>=16字>",
        "findings": ["<P0/P1/P2: 具体视口/图片 + 区域位置 + 现象与修改要求/肯定依据，>=12字>"],
    }


def _render_blind_review_prompt(
    *,
    task: str,
    surface: str,
    target_ref: str,
    shot_dir_rel: str,
    viewports: list[dict[str, Any]],
    style_id: str = "web_app",
    token_files: list[str] | None = None,
    prototype: bool = False,
) -> str:
    tokens = list(token_files or [])
    vp_lines, refs, vp_sizes = _format_viewport_lines(shot_dir_rel, viewports, prototype=prototype)
    dims_spec = dimension_specs_for_style(style_id)
    rubric_lines = [f"- **`{key}`（{label}）**：{rule}。" for key, label, rule in dims_spec]
    if prototype:
        rubric_lines.append(
            "- **原型交付红线**：严禁放行未对齐真实界面结构、白底黑字简陋线框、AI 塑料感渐变堆砌、把设计解释/免责废话塞进页面 DOM、或全页等权卡片平铺失焦的粗糙草稿。"
        )
    output_example = _build_blind_review_output_example(style_id, refs, dims_spec)
    rubric_heading = "## 第三步：六维视觉素材红线核查（`dimension_checks`，沿用标准 6 键映射）" if is_visual_asset_style(style_id) else "## 第三步：六维通用视觉红线核查（`dimension_checks`）"
    context_label = f"- 待审交互原型：`{target_ref}`（运行面：`{surface}`，设计风格：`{style_id}`）" if prototype else f"- 任务标识：`{task}`（运行面：`{surface}`，设计风格：`{style_id}`）"
    output_note = f"- 请直接返回以下 JSON 对象（仅用于呈交用户前的原型预审门禁，修清 P0/P1 至 `approved` 后方可交由用户确认 `{target_ref}`）：" if prototype else f"- 请直接返回以下 JSON 对象（可直接写入 `{target_ref}` 的 `ui.visual_review`）："
    body = [
        "## 角色与严格盲审立场", "", _PROMPT_BLIND_INTRO, "", "**真图盲审与纯看图提速铁律**：", _PROMPT_IRON_RULES, "",
        "## 待审界面上下文", "", context_label,
        "- 【用户场景与页面目标】：`<主智能体在此填写 1-2 句：面向哪类普通用户、解决什么核心任务；禁填代码实现与诱导通过语>`",
        "- 【本地 0.3 秒图片体检摘要】：`<主智能体粘贴 runtime inspect 输出的 summary_lines，供直接参考真实尺寸/亮度/出血指标>`",
        "- 必审多视口/双形态真实图片清单：", *vp_lines, "",
        "## 第一步：逐图真实画面复述（`screenshot_observations`，防假看图）", "",
        "打分前必须先逐张写出 >=16 字的肉眼观察：明确指出画面分区、核心可见文字、主视觉/主按钮位置，"
        "以及不同视口或缩略图之间的实际清晰度与排版变化。不同图片严禁复制同一句话。", "",
        *_style_and_token_section(style_id, tokens),
        rubric_heading, "",
        "逐项对照以下死规矩给出 >=12 字的肉眼观察（指明具体元素与视觉表现，禁止写“正常/通过/符合预期”等空话，六项文本不得互相照抄）：",
        *rubric_lines, "", "## 第四步：严格分级裁决规则与强制输出格式", "",
        "- **严重度分级（严防为放大镜微瑕无谓返工）**：\n"
        "  - `P0`（阻断必改）：跨端风格严重违和、脱离项目 Token 野生乱配、漏开发黑话/错字/AI 乱码畸变、响应式或缩略图截断挤叠糊团、字色发虚看不清或假图残图；\n"
        "  - `P1`（显性体验缺陷必改）：肉眼一眼可见的主次不分或等权卡片墙平铺、防御性解释长文案膨胀、贴边爆框拥挤、明显字重失衡或基线歪斜、廉价简笔画/塑料感退化、空/错状态无引导；\n"
        "  - `P2`（不阻断放行建议）：放大到原图才察觉的几像素级微差、轻微装饰尺寸偏好、锦上添花的润色建议或具体设计亮点肯定。",
        "- **裁决铁律**：仅当存在明确 `P0` 或肉眼显性 `P1` 问题时，`verdict` 必须为 `\"changes_requested\"`；"
        "**绝不为纯 `P2` 细枝末节打回返工**——当端风格、项目 Token 与六个维度全部无 `P0`/`P1` 瑕疵时，直接给 `\"approved\"` 并在 `findings` 记录 `P2` 建议。",
        output_note,
        "", "```json", json.dumps(output_example, ensure_ascii=False, indent=2), "```", "",
    ]
    return "\n".join(_prompt_caller_header(
        task, shot_dir_rel, target_ref,
        style_id=style_id, evidence_refs=refs, viewport_sizes=vp_sizes, prototype=prototype,
    ) + body)


def build_visual_director_prompt(
    *,
    task: str,
    surface: str,
    packet_ref: str,
    viewports: list[dict[str, Any]],
    style_id: str = "web_app",
    token_files: list[str] | None = None,
) -> str:
    packet_dir_rel = Path(packet_ref).parent.as_posix()
    shot_dir_rel = f"{packet_dir_rel}/evidence" if packet_dir_rel else "evidence"
    return _render_blind_review_prompt(
        task=task, surface=surface, target_ref=packet_ref,
        shot_dir_rel=packet_dir_rel, viewports=viewports,
        style_id=style_id, token_files=token_files, prototype=False,
    )


def build_prototype_visual_review_prompt(
    *,
    task: str,
    surface: str,
    viewports: list[dict[str, Any]],
    style_id: str = "web_app",
    token_files: list[str] | None = None,
) -> str:
    return _render_blind_review_prompt(
        task=task, surface=surface,
        target_ref=f".docs-harness/views/{task}-prototype.html",
        shot_dir_rel=prototype_shots_relpath(task),
        viewports=viewports, style_id=style_id,
        token_files=token_files, prototype=True,
    )


def _is_unfilled_placeholder(value: Any) -> bool:
    return isinstance(value, str) and value.strip().startswith("<") and value.strip().endswith(">")


def _checked_text(ctx: PacketContext, value: Any, label: str, *, min_len: int) -> str | None:
    if not text(ctx, value, label, min_len=min_len):
        return None
    if _is_unfilled_placeholder(value):
        ctx.error(
            "runtime_packet_placeholder_unfilled",
            f"{label} 仍是未替换的骨架占位符，必须填写真实视觉审查观察",
            label,
        )
        return None
    return normalize(str(value))


def is_untouched_committed_packet(target: Path | None, packet_path: Path | None) -> bool:
    """判断证据包是否为 Git HEAD 中已提交且本次未改动的存量包（用于新门禁向后兼容）。"""
    if target is None or packet_path is None:
        return False
    try:
        rel = packet_path.resolve().relative_to(target.resolve()).as_posix()
    except ValueError:
        return False
    if not rel.startswith("docs/runtime-verification/"):
        return False
    in_head = subprocess.run(
        ["git", "-C", str(target), "cat-file", "-e", f"HEAD:./{rel}"],
        capture_output=True,
        check=False,
    )
    if in_head.returncode != 0:
        return False
    packet_dir_rel = Path(rel).parent.as_posix()
    status = subprocess.run(
        ["git", "-C", str(target), "status", "--porcelain", "-z", "--", packet_dir_rel],
        capture_output=True,
        check=False,
    )
    return status.returncode == 0 and not status.stdout.strip()


def _is_untouched_committed_legacy_review(
    target: Path | None,
    packet_path: Path | None,
    obj: dict[str, Any],
) -> bool:
    if any(key in obj for key in VISUAL_REVIEW_V2_REQUIRED_FIELDS):
        return False
    return is_untouched_committed_packet(target, packet_path)


def _validate_screenshot_observations(
    ctx: PacketContext,
    raw_obs: Any,
    reviewed: list[str],
) -> None:
    label = "ui.visual_review.screenshot_observations"
    if not isinstance(raw_obs, dict):
        ctx.error("runtime_packet_object_invalid", f"{label} 必须是按截图路径索引的对象", label)
        return
    if reviewed:
        missing = [ref for ref in reviewed if ref not in raw_obs]
        extra = [ref for ref in raw_obs if ref not in set(reviewed)]
        if missing or extra:
            parts: list[str] = []
            if missing:
                parts.append("缺少截图复述：" + "、".join(missing))
            if extra:
                parts.append("包含未列入 reviewed_screenshots 的键：" + "、".join(extra))
            ctx.error("runtime_ui_visual_review_observations_invalid", f"{label} 必须与 reviewed_screenshots 逐一对应（{'；'.join(parts)}）", label)
    normalized_items: list[str] = []
    for ref in (reviewed or list(raw_obs)):
        if ref not in raw_obs:
            continue
        norm = _checked_text(ctx, raw_obs.get(ref), f"{label}[{ref}]", min_len=16)
        if norm is not None:
            normalized_items.append(norm)
    if len(normalized_items) >= 2 and len(set(normalized_items)) < len(normalized_items):
        ctx.error(
            "runtime_ui_visual_review_observations_duplicate",
            f"{label} 不同视口截图的画面复述不能互相照抄，须分别描述各视口实际看到的排版与文案",
            label,
        )


def _validate_dimension_and_token_checks(ctx: PacketContext, obj: dict[str, Any]) -> None:
    style_profile = obj.get("style_profile")
    if style_profile not in VISUAL_STYLE_IDS:
        ctx.error(
            "runtime_ui_visual_review_style_invalid",
            "ui.visual_review.style_profile 仅接受 " + "/".join(VISUAL_STYLE_IDS),
            "ui.visual_review.style_profile",
        )
    dim_label = "ui.visual_review.dimension_checks"
    dims = object_field(ctx, obj.get("dimension_checks"), dim_label, VISUAL_REVIEW_DIMENSIONS)
    normalized_dims: list[str] = []
    if dims is not None and required_fields(ctx, dims, VISUAL_REVIEW_DIMENSIONS, dim_label):
        for key in VISUAL_REVIEW_DIMENSIONS:
            norm = _checked_text(ctx, dims.get(key), f"{dim_label}.{key}", min_len=12)
            if norm is not None:
                normalized_dims.append(norm)
        if len(normalized_dims) >= 2 and len(set(normalized_dims)) < len(normalized_dims):
            ctx.error(
                "runtime_ui_visual_review_dimensions_duplicate",
                f"{dim_label} 六个维度的审查观察不能复制粘贴同一句话，须逐维给出具体判定依据",
                dim_label,
            )
    token_norm = _checked_text(ctx, obj.get("token_compliance"), "ui.visual_review.token_compliance", min_len=16)
    if token_norm is not None and token_norm in set(normalized_dims):
        ctx.error(
            "runtime_ui_visual_review_token_duplicate",
            "ui.visual_review.token_compliance 不能照抄 dimension_checks，须说明端风格与项目设计 Token 核查结论",
            "ui.visual_review.token_compliance",
        )


def _validate_review_core(
    ctx: PacketContext,
    obj: dict[str, Any],
    viewport_size_by_ref: dict[str, str],
) -> list[str]:
    reviewer = obj.get("reviewer")
    if reviewer not in VISUAL_REVIEWERS:
        ctx.error("runtime_ui_visual_review_invalid", "ui.visual_review.reviewer 仅接受 " + "/".join(VISUAL_REVIEWERS), "ui.visual_review.reviewer")
    fallback_reason = obj.get("fallback_reason")
    if reviewer == "fallback_self":
        _checked_text(ctx, fallback_reason, "ui.visual_review.fallback_reason", min_len=12)
    elif reviewer == "product_visual_director_subagent" and fallback_reason not in (None, ""):
        ctx.error("runtime_ui_visual_review_invalid", "由产品视觉总监子智能体审查时不要填写 fallback_reason", "ui.visual_review.fallback_reason")
    verdict = obj.get("verdict")
    if verdict not in VISUAL_REVIEW_VERDICTS:
        ctx.error("runtime_ui_visual_review_invalid", "ui.visual_review.verdict 仅接受 " + "/".join(VISUAL_REVIEW_VERDICTS), "ui.visual_review.verdict")
    elif verdict != "approved":
        ctx.error("runtime_ui_visual_review_unapproved", "ui.visual_review.verdict 必须为 approved；仍为 changes_requested 时须修复重截并复审通过", "ui.visual_review.verdict")
    reviewed = text_list(ctx, obj.get("reviewed_screenshots"), "ui.visual_review.reviewed_screenshots", min_items=2)
    if reviewed:
        if len(reviewed) != len(set(reviewed)):
            ctx.error("runtime_ui_visual_review_screenshots_invalid", "ui.visual_review.reviewed_screenshots 不能重复引用同一截图", "ui.visual_review.reviewed_screenshots")
        unknown = [ref for ref in reviewed if ref not in viewport_size_by_ref]
        if unknown:
            ctx.error("runtime_ui_visual_review_screenshots_invalid", "ui.visual_review.reviewed_screenshots 必须是 ui.viewports 中的真实截图：" + "、".join(unknown), "ui.visual_review.reviewed_screenshots")
        elif len({viewport_size_by_ref[ref] for ref in reviewed}) < 2:
            ctx.error("runtime_ui_visual_review_screenshots_invalid", "ui.visual_review.reviewed_screenshots 至少需覆盖 2 个不同尺寸视口的真实截图", "ui.visual_review.reviewed_screenshots")
    findings = text_list(ctx, obj.get("findings"), "ui.visual_review.findings", min_items=1)
    for idx, item in enumerate(findings):
        _checked_text(ctx, item, f"ui.visual_review.findings[{idx}]", min_len=12)
    return reviewed


def validate_ui_visual_review(
    ctx: PacketContext,
    ui: dict[str, Any],
    viewport_size_by_ref: dict[str, str],
    *,
    require_review: bool,
    target: Path | None = None,
    packet_path: Path | None = None,
) -> None:
    review = ui.get("visual_review")
    if review is None:
        if require_review:
            ctx.error(
                "runtime_ui_visual_review_missing",
                "关联 acceptance_ref 的 UI 运行态证据必须包含 ui.visual_review（产品视觉总监子智能体审查记录）",
                "ui.visual_review",
            )
        return
    obj = object_field(ctx, review, "ui.visual_review", VISUAL_REVIEW_FIELDS)
    if obj is None or not required_fields(ctx, obj, VISUAL_REVIEW_REQUIRED_FIELDS, "ui.visual_review"):
        return
    reviewed = _validate_review_core(ctx, obj, viewport_size_by_ref)
    if _is_untouched_committed_legacy_review(target, packet_path, obj):
        return
    missing_v2 = [key for key in VISUAL_REVIEW_V2_REQUIRED_FIELDS if key not in obj]
    if missing_v2:
        task = ctx.packet.get("task") if isinstance(ctx.packet.get("task"), str) else "<task>"
        prompt_hint = visual_director_prompt_relpath(task)
        ctx.error(
            "runtime_ui_visual_review_incomplete",
            f"ui.visual_review 缺少分端风格/Token/逐维审查必填字段：{', '.join(missing_v2)}（请按 {prompt_hint} 执行产品视觉总监审查）",
            "ui.visual_review",
        )
        return
    _validate_screenshot_observations(ctx, obj.get("screenshot_observations"), reviewed)
    _validate_dimension_and_token_checks(ctx, obj)
