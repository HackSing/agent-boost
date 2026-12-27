"""分端/分场景设计风格预设库、项目设计 Token 有界探针与前端实现前置设计简报生成。"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from runtime_packet import UI_SURFACES

DESIGN_BRIEF_DIR = ".docs-harness/inputs"


@dataclass(frozen=True)
class StyleProfile:
    id: str
    label: str
    scenarios: str
    design_dna: tuple[str, ...]
    anti_patterns: tuple[str, ...]


VISUAL_STYLE_PROFILES: dict[str, StyleProfile] = {
    "ios_hig": StyleProfile(
        id="ios_hig",
        label="iOS 苹果原生风格（Apple Human Interface Guidelines）",
        scenarios="iOS / iPadOS 原生应用或苹果端移动页面",
        design_dna=(
            "导航与层次：采用标准居中导航栏或大标题导航 + 底部半透明材质标签栏，页面留白克制通透",
            "造型与排版：连续平滑圆角（12–20pt）、内嵌分组列表（Inset Grouped）与清晰字重对比（SF 字体节奏）",
            "安全区与触控：严格避让顶部状态栏/灵动岛与底部 Home Indicator 安全区，点击热区 >= 44x44pt",
        ),
        anti_patterns=(
            "严禁混入 Android 式右下角悬浮圆按钮（FAB）遮挡列表、顶部密集多级汉堡菜单或直角粗黑描边",
            "严禁使用厚重黑脏阴影替代明暗色阶材质，或让底部主按钮紧贴屏幕物理底边侵犯安全区",
        ),
    ),
    "android_material": StyleProfile(
        id="android_material",
        label="Android Google 风格（Material Design 3）",
        scenarios="Android 原生应用或 Material You 体系移动页面",
        design_dna=(
            "色彩与表面：以 Surface Container 语义色阶区分卡片层级（替代厚重黑阴影），主色与 Tonal 次级按钮主次分明",
            "导航与热区：药丸指示器底部导航栏 / Top App Bar，所有交互控件最小触控热区 >= 48x48dp 并带按压涟漪反馈",
            "边到边适配：严格处理状态栏与底部手势导航栏 Edge-to-Edge 内边距，列表滚动不卡在系统栏下方",
        ),
        anti_patterns=(
            "严禁混搭 iOS 式左上角蓝色文字返回箭头+居中标题，或堆砌未经调和的高饱和纯红/纯蓝刺眼色块",
            "严禁点击区小于 48dp、卡片贴死屏幕左右边缘无 16dp 呼吸边距，或交互控件缺少按压/禁用态",
        ),
    ),
    "mobile_adaptive": StyleProfile(
        id="mobile_adaptive",
        label="跨平台现代移动风格（iOS & Android 自适应）",
        scenarios="Flutter / React Native / 移动端 H5 等跨双端移动界面",
        design_dna=(
            "拇指友好布局：核心主操作落入单手拇指易达区（底部安全区或首屏主卡片），触控目标 >= 44–48px",
            "呼吸感与折行：页面左右固定 16–20px 边距、卡片间距 12–16px，长标题与多语言文案支持优雅双行折行",
            "系统级自然感：尊重双端状态栏/底部手势条安全内边距与系统无衬线字体层级，字号不低于 12px",
        ),
        anti_patterns=(
            "严禁把桌面端多列密集数据表、仅靠鼠标悬停才显示的操作按钮或双层横向滚动条搬上手机屏",
            "严禁在窄屏（320–390px）出现横向溢出、标签与按钮互相挤压重叠或大片廉价霓虹渐变背景",
        ),
    ),
    "desktop_native": StyleProfile(
        id="desktop_native",
        label="桌面端原生生产力风格（Windows Fluent / macOS Desktop）",
        scenarios="Windows / macOS / Linux 桌面应用、Electron / Tauri / WPF / 系统托盘面板",
        design_dna=(
            "高密度空间秩序：采用侧边导航 + 主工作区 + 可选详情/检查器分栏结构，以 1px 细分割线或微弱表面色差划分区域",
            "桌面级精致尺度：使用紧凑精准控件（按钮高 28–34px、正文字号 13–14px），充分利用宽屏横向空间并约束阅读行宽",
            "键鼠全态交互：所有可交互元素必须具备清晰的鼠标 Hover 态、Active 态、键盘 Tab 焦点环与常用快捷键设计",
        ),
        anti_patterns=(
            "严禁将手机端傻大粗的全宽巨型按钮、超大字号松散卡片直接等比放大铺满桌面窗口",
            "严禁缺失鼠标悬停与键盘焦点反馈、窗口缩窄至紧凑尺寸（如 1024x768）时侧栏/弹窗被硬裁切或出现嵌套滚动地狱",
        ),
    ),
    "web_app": StyleProfile(
        id="web_app",
        label="现代 Web 应用与工作台风格（Modern Web / SaaS）",
        scenarios="浏览器 Web 应用、SaaS 控制台、AI 工作台与交互网页",
        design_dna=(
            "克制栅格与色盘：对齐 Linear / Vercel / Stripe 质感，严格遵守 4/8px 间距栅格，干净中性底色配唯一品牌主行动色",
            "边界与行宽控制：优先使用 1px 低对比度细描边与色阶区分模块；宽屏主内容设置合理 max-width 防止拉成超长细面条",
            "全视口响应式：桌面多栏在移动窄屏平滑重排为单列堆叠，空/加载/错误/聚焦态视觉反馈即时连贯",
        ),
        anti_patterns=(
            "严禁“AI 廉价塑料感”：禁止满屏紫蓝霓虹渐变、发光厚阴影、五颜六色徽章乱飞或拿 Emoji 充当正式功能图标",
            "严禁宽屏内容左右贴边散架、窄屏顶栏按钮挤爆视口，或同一页面混用多套圆角与字号体系",
        ),
    ),
    "cover_editorial": StyleProfile(
        id="cover_editorial",
        label="品牌封面 / 海报 / 视觉分享卡风格（Editorial Cover & Poster）",
        scenarios="文章/视频封面、日报海报、社交分享卡片、营销首屏 Hero 与品牌视觉图",
        design_dna=(
            "单一视觉锚点与构图：采用杂志海报级三分法/对角线或中心焦点构图，留白充足（留白占比 >= 35%），一眼抓住核心主题",
            "强张力字体排印：主标题、副标题与角标形成鲜明字号与字重级差（主标题精炼抓人），严控总字数不堆砌段落",
            "高级色盘与出血区：主色+底色+点缀色严格控制在 3 色以内并保证文字高对比清晰可读，四周预留 >= 8% 安全出血边距防平台裁切",
        ),
        anti_patterns=(
            "严禁把封面海报排成“塞满密密麻麻小字的后台表单或说明书 PPT”，或出现多个等大焦点互相抢戏",
            "严禁文字贴死画布四边无安全出血区、廉价高饱和撞色渐变，或将文字直接压在杂乱高对比背景图上发花难辨",
        ),
    ),
    "illustration_asset": StyleProfile(
        id="illustration_asset",
        label="产品插图 / 空状态配图 / 引导与概念插画风格（Product Illustration & Graphic Asset）",
        scenarios="产品空状态插画、新手引导（Onboarding）配图、文章概念配图、功能示意图与徽章/图标组",
        design_dna=(
            "笔触与透视高度统一：全套插图锁定单一画风（克制扁平几何矢量、单线微肌理或柔和 2.5D 等轴），统一描边粗细、圆角曲率与光源方向",
            "品牌色融合与底色自适应：直接提取项目设计 Token 主色与中性辅助色（点缀色克制），内嵌界面时采用透明底或无缝融入亮/暗容器表面，四周留足呼吸空间",
            "表意直白且画面零碎字：用 1–2 个干净具象的视觉隐喻传达状态或概念，插图内默认不嵌或极少嵌正文小字（文案交给宿主 UI，防缩放糊字与多语言失灵）",
        ),
        anti_patterns=(
            "严禁“AI 生图廉价塑料感与画风杂糅”：禁止油腻高饱和 3D 赛博荧光渲染、解剖/器械结构畸变、画面内出现乱码伪英文字符，或同页混搭写实照片与扁平矢量",
            "严禁硬白底贴片与喧宾夺主：严禁带突兀纯白矩形底块硬贴在深色/浅灰容器上（未抠图贴纸感），或高饱和杂色压过页面真正的主操作按钮（Primary CTA）",
        ),
    ),
}
VISUAL_STYLE_IDS: tuple[str, ...] = tuple(VISUAL_STYLE_PROFILES)
VISUAL_ASSET_STYLES: tuple[str, ...] = ("cover_editorial", "illustration_asset")

AI_IMAGE_PROMPT_RULES: tuple[str, ...] = (
    "**画芯与排版解耦**：严禁在生图提示词中用精确百分比坐标命令生图模型排全版（极易爆框裁切）；"
    "AI 只负责生成纯净无字的独立画芯或底板，画幅留白、无缝铺底与全部可读大字一律交由 HTML/代码脚本精确控制",
    "**锁定正向工艺与密度锚点**：明确写出纸张/表面材质、笔触或排线密度、光影质感与构图节奏"
    "（如“高密度铜版交叉排线 + 游标刻度 + 哑光手工蜡印”），禁止只写抽象形容词导致退化成简笔画或廉价矢量",
    "**配角与点缀必须写相对尺码**：所有印章、徽标、次要器物须给出明确相对比例参照"
    "（如“直径不超过画框高度的 1/6”），防止生成体量过大抢戏或压迫边界",
    "**禁止色调与质感指令自相矛盾**：写死“纯单色墨黑”就不得同段夹带“黄铜/金属暖色”，"
    "写死“立体浮雕质感”就不得段尾附加“零阴影零立体”",
    "**严格零伪字与零测量数字隔离**：画面内零中英文正文、零数字标号、零伪拉丁字母，全部可读文字交由外部排版渲染；"
    "同时**不要在物体形态描述里写具体角度或尺寸数字**（如“18 度”“5mm”，改用自然形态词如“微微张开呈细长 V 形”），防止生图模型将其字面画成标注文字",
    "**参考图只借工艺不死套旧构图**：带参考图生图时必须声明继承的材质/光线/色板基因并显式剥离旧物件与旧版式；"
    "出图后第一时间运行 `harness.py runtime inspect --check-bleed`（0.3 秒）确认零爆框、零坏图再合成",
)


def is_visual_asset_style(style_id: str | None) -> bool:
    return style_id in VISUAL_ASSET_STYLES

_IGNORED_DIRS = frozenset({
    ".git", "node_modules", "dist", "build", "out", "coverage", "target",
    "__pycache__", ".next", ".nuxt", ".dart_tool", ".gradle", "Pods",
    "DerivedData", "vendor", ".venv", "venv", ".docs-harness", "docs",
    "tests", "test", "__tests__",
})
_ROOT_TOKEN_CONFIGS = (
    "tailwind.config.ts", "tailwind.config.js", "tailwind.config.mjs", "tailwind.config.cjs",
    "unocss.config.ts", "unocss.config.js", "uno.config.ts", "theme.config.ts", "theme.config.js",
)
_SCAN_ROOTS = (
    "src", "app", "lib", "styles", "style", "design", "theme", "ui",
    "client", "renderer", "packages", "components", "ios", "android",
)
_TOKEN_EXTS = frozenset({
    ".css", ".scss", ".less", ".ts", ".tsx", ".js", ".mjs", ".json",
    ".dart", ".swift", ".kt", ".xml",
})
_STRONG_TOKEN_STEMS = (
    "token", "tokens", "design-system", "design_system", "designsystem",
    "theme", "themes", "app_theme", "apptheme", "color", "colors",
    "app_colors", "appcolors", "palette", "variables", "vars",
    "typography", "spacing",
)
_CSS_ENTRY_NAMES = frozenset({
    "globals.css", "global.css", "index.css", "app.css", "main.css", "root.css", "base.css",
})
_MAX_SCAN_DEPTH = 4
_MAX_SCANNED_FILES = 400
_MAX_DETECTED_TOKENS = 8

_CAPTURE_IGNORED_DIRS = _IGNORED_DIRS - {"tests", "test", "__tests__"}
_CAPTURE_ROOT_CONFIGS = (
    "playwright.config.ts", "playwright.config.js", "playwright.config.mjs",
    "cypress.config.ts", "cypress.config.js", "wdio.conf.ts", "wdio.conf.js",
)
_CAPTURE_DIR_NAMES = ("test", "tests", "__tests__", "e2e", "integration_test", "scripts", "tools")
_CAPTURE_SUBPROJECT_DIRS = ("app", "client", "frontend", "web", "desktop", "renderer", "mobile", "ui")
_CAPTURE_EXTS = frozenset({".dart", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".sh", ".ps1", ".swift", ".kt"})
_STRONG_CAPTURE_HELPER_STEMS = (
    "runtime_capture", "capture_runtime", "screenshot_helper", "capture_helper",
    "capture_evidence", "visual_capture", "golden_helper", "snapshot_helper",
    "screenshot",
)
_WEAK_CAPTURE_HELPER_STEMS = ("capture", "snapshot")
_WEAK_CAPTURE_CONTENT_HINTS = (
    ".png", "screenshot", "toimage", "capturepage", "golden", "viewport",
    "playwright", "puppeteer", "imagegrab", "webview",
)
_CAPTURE_CALL_PATTERNS = (
    "toImage(", "page.screenshot(", "takeScreenshot(", "matchesGoldenFile(",
    "save_screenshot(", "capturePng(", "captureWidget(", "captureRuntime",
)
_ENV_VAR_PATTERNS = (
    re.compile(r"Platform\.environment\[['\"]([A-Z][A-Z0-9_]{2,})['\"]\]"),
    re.compile(r"(?:String|bool)\.fromEnvironment\(\s*['\"]([A-Z][A-Z0-9_]{2,})['\"]"),
    re.compile(r"process\.env\.([A-Z][A-Z0-9_]{2,})\b"),
    re.compile(r"process\.env\[['\"]([A-Z][A-Z0-9_]{2,})['\"]\]"),
    re.compile(r"os\.(?:environ\.get|getenv)\(\s*['\"]([A-Z][A-Z0-9_]{2,})['\"]"),
    re.compile(r"os\.environ\[['\"]([A-Z][A-Z0-9_]{2,})['\"]\]"),
)
_CAPTURE_ENV_HINTS = (
    "CAPTURE", "SCREENSHOT", "SNAPSHOT", "GOLDEN", "VISUAL", "EVIDENCE",
    "PLAYWRIGHT", "HEADLESS", "RUNTIME_UI",
)
_HARNESS_OWN_SCRIPTS = frozenset({
    "harness.py", "image_probe.py", "runtime_check.py", "runtime_init.py",
    "design_style_brief.py", "visual_review.py",
})
_MAX_CAPTURE_SCAN_DEPTH, _MAX_CAPTURE_SCAN_FILES = 4, 400
_MAX_CAPTURE_HELPERS, _MAX_CAPTURE_EXAMPLES, _MAX_CAPTURE_ENV_VARS = 4, 2, 6
_CAPTURE_READ_BYTES = 24576


def frontend_design_brief_relpath(task: str) -> str:
    return f"{DESIGN_BRIEF_DIR}/{task}-frontend-design-brief.md"


def resolve_style_profile(target: Path, surface: str, explicit_style: str | None = None) -> str:
    if surface not in UI_SURFACES:
        if explicit_style:
            raise ValueError(
                f"非 UI 运行面（{surface}）不支持 --style；封面海报或插图视觉任务请使用 --surface web_ui --style cover_editorial|illustration_asset"
            )
        return ""
    if explicit_style:
        if explicit_style not in VISUAL_STYLE_PROFILES:
            raise ValueError("style 仅接受 " + "/".join(VISUAL_STYLE_IDS))
        return explicit_style
    if surface == "desktop_ui":
        return "desktop_native"
    if surface == "web_ui":
        return "web_app"
    has_ios = (target / "ios").is_dir() or (target / "Package.swift").is_file() or any(target.glob("*.xcodeproj"))
    has_android = (
        (target / "android").is_dir()
        or (target / "build.gradle").is_file()
        or (target / "build.gradle.kts").is_file()
    )
    if has_ios and not has_android:
        return "ios_hig"
    if has_android and not has_ios:
        return "android_material"
    return "mobile_adaptive"


def _has_css_custom_properties(path: Path) -> bool:
    try:
        head = path.read_bytes()[:4096].decode("utf-8", errors="ignore")
    except OSError:
        return False
    return "--" in head or "@theme" in head


def _walk_bounded_token_candidates(base: Path, target: Path, budget: list[int]) -> list[tuple[int, str]]:
    hits: list[tuple[int, str]] = []
    stack: list[tuple[Path, int]] = [(base, 0)]
    while stack and budget[0] > 0:
        current, depth = stack.pop()
        try:
            entries = sorted(current.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue
        for entry in entries:
            if entry.name in _IGNORED_DIRS or entry.is_symlink():
                continue
            if entry.is_dir():
                if entry.name.endswith(".xcassets") and "color" in entry.name.lower():
                    hits.append((0, entry.relative_to(target).as_posix()))
                elif depth < _MAX_SCAN_DEPTH:
                    stack.append((entry, depth + 1))
                continue
            budget[0] -= 1
            if budget[0] <= 0:
                break
            ext = entry.suffix.lower()
            if ext not in _TOKEN_EXTS:
                continue
            lower_name = entry.name.lower()
            stem = entry.stem.lower()
            rel = entry.relative_to(target).as_posix()
            if any(part == stem or stem.startswith(f"{part}.") or part in stem for part in _STRONG_TOKEN_STEMS):
                hits.append((0, rel))
            elif lower_name in _CSS_ENTRY_NAMES and _has_css_custom_properties(entry):
                hits.append((1, rel))
    return hits


def discover_design_token_files(target: Path) -> list[str]:
    target = Path(target).resolve()
    ranked: list[tuple[int, str]] = []
    for cfg in _ROOT_TOKEN_CONFIGS:
        candidate = target / cfg
        if candidate.is_file() and not candidate.is_symlink():
            ranked.append((0, cfg))
    budget = [_MAX_SCANNED_FILES]
    roots = [target / name for name in _SCAN_ROOTS if (target / name).is_dir()]
    for root in roots:
        ranked.extend(_walk_bounded_token_candidates(root, target, budget))
    if not roots:
        ranked.extend(_walk_bounded_token_candidates(target, target, budget))
    seen: set[str] = set()
    ordered: list[str] = []
    for _, rel in sorted(ranked, key=lambda item: (item[0], len(item[1]), item[1])):
        if rel not in seen:
            seen.add(rel)
            ordered.append(rel)
            if len(ordered) >= _MAX_DETECTED_TOKENS:
                break
    return ordered


def _is_test_filename(name: str) -> bool:
    stem = Path(name.lower()).stem
    return stem.endswith(("_test", ".test", ".spec", "_spec")) or stem.startswith("test_")


def _capture_scan_roots(target: Path) -> list[Path]:
    bases = [target, *(target / sub for sub in _CAPTURE_SUBPROJECT_DIRS)]
    pkg_dir = target / "packages"
    if pkg_dir.is_dir() and not pkg_dir.is_symlink():
        try:
            bases.extend(sorted(pkg_dir.iterdir(), key=lambda p: p.name.lower())[:12])
        except OSError:
            pass
    roots: list[Path] = []
    seen: set[Path] = set()
    for base in bases:
        if not base.is_dir() or base.is_symlink():
            continue
        for name in _CAPTURE_DIR_NAMES:
            cand = base / name
            if cand.is_dir() and not cand.is_symlink():
                resolved = cand.resolve()
                if resolved not in seen:
                    seen.add(resolved)
                    roots.append(cand)
    return roots


def _walk_capture_files(target: Path) -> list[Path]:
    found: list[Path] = []
    budget = _MAX_CAPTURE_SCAN_FILES
    for root in _capture_scan_roots(target):
        stack: list[tuple[Path, int]] = [(root, 0)]
        while stack and budget > 0:
            current, depth = stack.pop()
            try:
                entries = sorted(current.iterdir(), key=lambda p: p.name.lower())
            except OSError:
                continue
            for entry in entries:
                if entry.name in _CAPTURE_IGNORED_DIRS or entry.is_symlink():
                    continue
                if entry.is_dir():
                    if depth < _MAX_CAPTURE_SCAN_DEPTH:
                        stack.append((entry, depth + 1))
                    continue
                budget -= 1
                if budget <= 0:
                    break
                if entry.suffix.lower() in _CAPTURE_EXTS:
                    found.append(entry)
    return found


def _read_text_head(path: Path) -> str:
    try:
        return path.read_bytes()[:_CAPTURE_READ_BYTES].decode("utf-8", errors="ignore")
    except OSError:
        return ""


def _extract_capture_env_vars(text: str) -> list[str]:
    hits: list[str] = []
    for pattern in _ENV_VAR_PATTERNS:
        for match in pattern.findall(text):
            if any(hint in match for hint in _CAPTURE_ENV_HINTS) and match not in hits:
                hits.append(match)
    return hits


def _select_capture_examples(
    target: Path, test_files: list[Path], helper_files: list[Path],
) -> tuple[list[str], list[str]]:
    helper_needles = [
        needle
        for p in helper_files if p.name not in _CAPTURE_ROOT_CONFIGS
        for needle in (p.name, p.stem if len(p.stem) >= 6 else p.name)
    ]
    ranked: list[tuple[int, int, str, list[str]]] = []
    for path in test_files:
        text = _read_text_head(path)
        if not text:
            continue
        refs_helper = any(needle in text for needle in helper_needles)
        if not (refs_helper or any(marker in text for marker in _CAPTURE_CALL_PATTERNS)):
            continue
        env_vars = _extract_capture_env_vars(text)
        priority = (0 if refs_helper else 2) + (0 if env_vars else 1)
        rel = path.relative_to(target).as_posix()
        ranked.append((priority, len(rel), rel, env_vars))
    examples: list[str] = []
    collected_envs: list[str] = []
    for _, _, rel, env_vars in sorted(ranked):
        if rel not in examples and len(examples) < _MAX_CAPTURE_EXAMPLES:
            examples.append(rel)
        for var in env_vars:
            if var not in collected_envs and len(collected_envs) < _MAX_CAPTURE_ENV_VARS:
                collected_envs.append(var)
    return (examples, collected_envs)


def discover_capture_setup(target: Path) -> dict[str, list[str]]:
    """有界探测项目既有离屏截图底座、参考测试样例与截图触发环境变量。"""
    target = Path(target).resolve()
    helper_ranked: list[tuple[int, int, str, Path]] = [
        (0, len(cfg), cfg, target / cfg)
        for cfg in _CAPTURE_ROOT_CONFIGS
        if (target / cfg).is_file() and not (target / cfg).is_symlink()
    ]
    test_files: list[Path] = []
    for entry in _walk_capture_files(target):
        rel = entry.relative_to(target).as_posix()
        if rel.startswith("scripts/") and entry.name in _HARNESS_OWN_SCRIPTS:
            continue
        if _is_test_filename(entry.name):
            test_files.append(entry)
            continue
        stem = entry.stem.lower()
        if any(token in stem for token in _STRONG_CAPTURE_HELPER_STEMS):
            helper_ranked.append((0, len(rel), rel, entry))
        elif any(token in stem for token in _WEAK_CAPTURE_HELPER_STEMS):
            head_lower = _read_text_head(entry).lower()
            if any(hint in head_lower for hint in _WEAK_CAPTURE_CONTENT_HINTS):
                helper_ranked.append((1, len(rel), rel, entry))
    helpers, helper_paths = [], []
    for _, _, rel, path in sorted(helper_ranked, key=lambda item: (item[0], item[1], item[2])):
        if rel not in helpers and len(helpers) < _MAX_CAPTURE_HELPERS:
            helpers.append(rel)
            helper_paths.append(path)
    examples, env_vars = _select_capture_examples(target, test_files, helper_paths)
    for path in helper_paths:
        for var in _extract_capture_env_vars(_read_text_head(path)):
            if var not in env_vars and len(env_vars) < _MAX_CAPTURE_ENV_VARS:
                env_vars.append(var)
    return {"helpers": helpers, "examples": examples, "env_vars": env_vars}


def format_capture_guidance_lines(capture_setup: dict[str, list[str]] | None) -> list[str]:
    setup = capture_setup or {}
    helpers = setup.get("helpers") or []
    examples = setup.get("examples") or []
    env_vars = setup.get("env_vars") or []
    if not (helpers or examples or env_vars):
        return [
            "- **项目截图底座状态**：未探测到既有离屏截图工具；请采用后台无头测试/渲染方式落盘截图，"
            "并在编写测试前将目标页面、依赖接口与数据模型一轮并行读齐。",
        ]
    lines = [
        "- **本项目既有离屏截图底座与样例（已自动探测，写截图用例前须与被测页面的接口、数据模型一轮并行读齐，勿逐个翻找）**：",
    ]
    if helpers:
        lines.append("  - 截图工具/配置：" + "、".join(f"`{item}`" for item in helpers))
    if examples:
        lines.append("  - 已有截图样例：" + "、".join(f"`{item}`" for item in examples))
    if env_vars:
        lines.append(
            "  - 已识别截图开关环境变量："
            + "、".join(f"`{var}`" for var in env_vars)
            + "（直接复用既有触发约定，不另造冲突开关）"
        )
    return lines


def format_token_guidance_lines(token_files: list[str], *, for_reviewer: bool) -> list[str]:
    if token_files:
        header = (
            "- **本项目既有设计 Token 真源（已自动探测，审查时必须只读抽查核对）**："
            if for_reviewer
            else "- **本项目既有设计 Token 真源（已自动探测，实现前必须先读取并 100% 复用）**："
        )
        bullets = [f"  - `{path}`" for path in token_files]
        rule = (
            "  - **Token 审查红线**：界面颜色、圆角、字号阶梯、间距步进与组件形态必须与上述项目设计系统一致；"
            "凡是擅自硬编码脱离项目色板/圆角体系、做出与原项目割裂的“野生页面”，直接记 `P0/P1` 打回！"
            if for_reviewer
            else "  - **Token 复用铁律**：写原型和正式代码前必须先 `read_file` 阅读上述 Token/主题文件，所有颜色、背景、边框、"
            "字号、间距、圆角、阴影一律引用既有 Token/主题变量与共享组件，严禁散落硬编码魔法色值与野生像素！"
        )
        return [header, *bullets, rule]
    if for_reviewer:
        return [
            "- **项目设计 Token 状态**：当前目录未探测到既有全局 Token 文件（新项目或独立视觉产物）。",
            "  - **Token 审查红线**：检查画面是否保持高度统一的色盘（不超过 1 主色 + 中性色阶 + 语义色）、统一圆角与 4/8px 间距步进；若同一界面出现多套杂乱圆角/字号或散乱拼凑色块，记 `P1` 打回。",
        ]
    return [
        "- **项目设计 Token 状态**：当前目录未探测到既有全局 Token 文件（新项目或独立视觉产物）。",
        "  - **Token 建制铁律**：正式写组件前，必须先在样式入口集中定义一套符合本端风格的 Token 变量（表面底色阶、唯一主行动色、正文/次要字色、字号阶梯、4/8px 间距步进、统一圆角），所有组件一律引用 Token，严禁在模板中散落硬编码魔法数字！",
    ]


def _build_delivery_checklist(
    *,
    task: str,
    style_id: str,
    packet_ref: str,
    visual_prompt_ref: str | None,
    proto_prompt_ref: str | None = None,
) -> list[str]:
    evidence_dir = f"{Path(packet_ref).parent.as_posix()}/evidence"
    inspect_cmd = f"`python3 scripts/harness.py runtime inspect --target . --image {evidence_dir}/<图1> --image {evidence_dir}/<图2> --check-bleed --json`"
    if is_visual_asset_style(style_id):
        prompt_rules = [f"{idx}. {rule}。" for idx, rule in enumerate(AI_IMAGE_PROMPT_RULES, start=1)]
        closeout = (
            f"3. **先 0.3 秒体检、再轻量档视觉总监盲审**：出齐高清成品图与缩略/对比图后，先运行 {inspect_cmd} 生成确定性像素体检摘要（当场拦截爆框、白黑废图、边缘漏底与重复图），再将体检摘要贴入 `{visual_prompt_ref}` 委派轻量快速档只读子智能体（禁写像素脚本、只看图裁决）执行同源盲审并写入 `{packet_ref}` 的 `ui.visual_review`。"
            if visual_prompt_ref
            else f"3. **先 0.3 秒体检再自查收敛**：成品图写入 `{evidence_dir}/` 后，先运行 {inspect_cmd} 核对尺寸、漏底与出血留白，对照本简报确认无误后完成 `{packet_ref}` 校验。"
        )
        return [
            "## 四、AI 生图提示词编译铁律（6 条防翻车源头护栏）",
            "",
            *prompt_rules,
            "",
            "## 五、视觉素材三步交付清单",
            "",
            "1. **先锁文案与视觉规范**：动工生图前先锁定主/副文案与项目既有色板 Token，严禁未锁文案先抢跑生图。",
            "2. **纯净画芯生图 + 代码精确排版**：按上方 6 条铁律产出无字画芯/底板，再用独立 HTML/排版脚本完成 2× 高清大字合成并同步生成 `400px` 缩略图（或亮/暗底嵌入对比图）。",
            closeout,
        ]
    closeout_line = (
        f"4. **完工截图、0.3 秒体检与同源盲审**：后台隐藏窗口/无头模拟器截取至少 2 个不同视口真图后，先运行 `python3 scripts/harness.py runtime inspect --target . --image {evidence_dir}/<图1> --image {evidence_dir}/<图2> --json` 获取确定性像素体检摘要，再贴入 `{visual_prompt_ref}` 委派轻量快速档只读子智能体（禁写像素脚本）执行「产品视觉总监」盲审，写入 `{packet_ref}` 的 `ui.visual_review`。"
        if visual_prompt_ref
        else f"4. **完工后台截图自查与轻量收尾**：在后台截取真实渲染图放入 `{evidence_dir}/`，先跑 `runtime inspect` 确认非空白/尺寸匹配；C 级本地 `{packet_ref}` 每项写 1 句精炼事实即可（不把千字审查长文塞回本地临时包），最后用 `report init` + `report closeout --packet {packet_ref}` 一键完成收尾总检。"
    )
    proto_gate = (
        f"呈交用户前必须先无头截双视口与关键状态图（`.docs-harness/views/{task}-prototype-shots/`）、"
        f"运行 `runtime inspect` 并按 `{proto_prompt_ref}` 过「产品视觉总监」预审修清 P0/P1"
        if proto_prompt_ref
        else "呈交用户前须先无头截双视口与关键状态图、跑 `runtime inspect` 并自审或过「产品视觉总监」盲审修清 P0/P1"
    )
    return [
        "## 四、前端交付四步执行清单",
        "",
        "1. **先锁 Token 与既有组件**：先读上方探测到的项目设计 Token 与既有共享组件库，确定本次复用的颜色、间距、圆角与状态组件，不重复造野生轮子。",
        f"2. **较大改动先定焦点与文案预算、出原型并过视觉预审**：动手前先锁定唯一首屏主焦点（50%+ 注意力）、唯一高亮主按钮及须折叠披露的次要项（用主从面积差与留白/细线替代等大等重卡片墙平铺）；界面只留终端用户短文案（单卡辅助语 <=1 句、禁 >2 行说明段及“注：/演示数据/本功能用于”等防御性元话术，设计解释一律剥离至伴生评审文档）；新增页面、核心弹窗或布局交互大改时，按本风格生成单文件可点击原型（`.docs-harness/views/{task}-prototype.html`，含正常/空/加载/错误状态切换与双视口预览）；**{proto_gate}**，严禁未审先交粗糙初稿给用户，确认后再写正式代码（禁复制原型内联样式）。",
        "3. **全状态与纯消费者文案实现**：同步实现正常、空状态（带明确下一步引导按钮）、加载态、错误恢复态与聚焦/悬停态；所有可见文字只写用户能做什么和下一步，严禁漏出英文异常名、错误码、字段名、只写“操作失败”，或堆砌解释性免责废话。",
        closeout_line,
    ]


def build_frontend_design_brief(
    *,
    task: str,
    surface: str,
    style_id: str,
    token_files: list[str],
    packet_ref: str,
    visual_prompt_ref: str | None,
    proto_prompt_ref: str | None = None,
    capture_setup: dict[str, list[str]] | None = None,
) -> str:
    profile = VISUAL_STYLE_PROFILES[style_id]
    dna_lines = [f"- {line}。" for line in profile.design_dna]
    ban_lines = [f"- {line}。" for line in profile.anti_patterns]
    token_lines = format_token_guidance_lines(token_files, for_reviewer=False)
    capture_lines = [] if is_visual_asset_style(style_id) else format_capture_guidance_lines(capture_setup)
    checklist = _build_delivery_checklist(
        task=task, style_id=style_id, packet_ref=packet_ref,
        visual_prompt_ref=visual_prompt_ref, proto_prompt_ref=proto_prompt_ref,
    )
    heading = (
        f"# 视觉素材设计与 AI 生图前置规范（{task}）"
        if is_visual_asset_style(style_id)
        else f"# 前端设计风格与项目 Token 实现前置规范（{task}）"
    )
    return "\n".join([
        heading, "",
        "> **主智能体开工前必读（写生图提示词、HTML 原型或正式 UI 代码前必须加载本规范）**：",
        f"> 当前任务运行面为 `{surface}`，绑定设计风格为 **`{profile.id}` — {profile.label}**（适用：{profile.scenarios}）。",
        "> 如需切换场景（例如海报封面用 `--style cover_editorial`、产品插图用 `--style illustration_asset`、苹果原生用 `--style ios_hig`、安卓用 `--style android_material`），请用 `runtime init ... --style <风格> --force` 重新生成。",
        "", "## 一、分端/分场景正向设计基因（实现基线）", "", *dna_lines,
        "", "## 二、跨端串味与廉价感一票否决禁区（实现与生图时严禁触犯）", "", *ban_lines,
        "", "## 三、当前项目设计 Token 与组件复用约束", "", *token_lines, *capture_lines,
        "", *checklist, "",
    ])
