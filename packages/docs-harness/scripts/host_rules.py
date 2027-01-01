"""宿主级用户全局规则定义与幂等落盘。

显式执行 `project init/upgrade --host antigravity --apply` 时
同步写入 `~/.gemini/config/rules/docs-harness-*.md`，不占用项目 `AGENTS.md`
的 18 KB 受管入口预算，也不影响非 Antigravity 宿主。
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path

from managed_assets import atomic_write_text

ANTIGRAVITY_RULES_RELATIVE = (".gemini", "config", "rules")

ANTIGRAVITY_SUBAGENTS_RULE_CONTENT = """---
trigger: always_on
---

<!-- docs-harness:managed-host-rule:antigravity-subagents -->
# Antigravity 子智能体与默认 Agent 配额约束

- 在 Antigravity 中委派子智能体（如并行取证、实现/评审、「产品视觉总监」截图审查、ADR 复审等）时，\
**必须**直接通过 `invoke_subagent` 调用内置子智能体类型（只读场景用 `research`，读写/执行场景用 `self`，\
网页交互用 `browser`，生图用 `image-generator`），通过 `Role` 和 `Prompt` 赋予具体角色与任务书。
- **禁止**调用 `define_subagent` 动态创建自定义子智能体类型，除非用户本次明确要求定义新子智能体。
- **禁止**主动创建 `.agents/agents/*`、`~/.gemini/config/agents/*` 等自定义 agent 定义，\
或切换/引导使用 `--agent` / `/agents` 自定义主 agent；需要沉淀持久指令时，统一写入 Rules\
（`AGENTS.md` / `GEMINI.md` / `~/.gemini/config/rules/*.md`）或 Skills（`SKILL.md`），\
维持默认 agent 的 1× 标准配额费率（参考 `google-antigravity/antigravity-cli#1890`）。

## 视觉审查与生图子智能体提速铁律

- **原型呈交前与完工后双门禁（轻量档 + 禁写像素脚本）**：无论是**可点击交互原型呈交用户确认前**还是**正式功能完工截图后**，\
委派「产品视觉总监」审查截图/封面/插图时，均调用 `invoke_subagent(TypeName="research", Role="产品视觉总监", Model="flash", ...)` \
走轻量快速档（仅极复杂多图美学争议时才升级 `inherit`）；任务书必须明确**禁止视觉总监临场编写或运行 Python/shell 像素测量脚本**，\
单轮只做 1–2 次纯读图与 Token 查阅后快速裁决；4K 放大镜下几像素级微差归 `P2` 放行，不触发返工。
- **确定性体检前置 + 审查结果结构化直通 + 二审复用原会话**：送审前先跑 `harness.py runtime inspect`（或项目既有硬校验脚本）0.3 秒算出真实分辨率、\
白/黑屏废图、边缘漏底与出血留白并贴入任务书（原型截图存 `.docs-harness/views/<task>-prototype-shots/`，正式证据截图存 `evidence/`）；\
无论复杂或 C 级任务，均要求视觉总监直接返回可直接落盘的 `ui.visual_review` 标准 JSON 块（或 5 行精炼裁决），\
主智能体核对后原样并入，严禁在高上下文下逐字重抄长文；C 级 `risk=simple` 本地临时 `packet.json` 每项保持一句精炼事实，不把千字审查长文灌入本地临时包；\
若打回修改，第 2/3 轮**必须用 `send_message` 复用同一视觉总监子智能体**，仅重读改动图做增量复核，严禁另起新会话从头全审。
- **AI 生图源头画芯与排版解耦**：调 `image-generator` 或外部生图通道生成封面/插图底板时，\
严禁拿精确百分比留白坐标命令生图模型排全版（极易爆框）；优先只让生图模型画纯净无字的独立画芯，\
画幅留白与文字排印交由代码控制，提示词须锁死正向材质密度、配角相对尺码、零冲突色调且**零画面伪字/禁写具体角度尺寸数字**（防字面画成标注）。

## 全任务两步收尾提速铁律

- **先判必要，不读不改无关文档**：未新增模块且未改公开接口时直接跳过 `docs/CODEMAP.md`；非用户可见行为改动且非版本发布时直接跳过 `CHANGELOG.md`。
- **一轮写齐**：有改动的任务先用 `python3 scripts/harness.py report init --task <任务名> [--packet <证据包>]`（0.2 秒自动预填 `git status` 改动路径与证据包摘要，免查 `report --help`），\
或在同一批编辑中一次性写完必要文档、证据包与收尾报告，不把文档与收尾报告拆成多轮写入。
- **一轮总检**：收尾直接运行一条 `python3 scripts/harness.py report closeout --target . --path <报告> [--packet <证据包>] [--strict] --json` \
一次性完成 `report check` + `runtime check`（如有）+ `assets-check` + `git status`，禁止再拆成 3–4 轮串行跑单项检查。

## 并行子智能体防冷启动与防撞锁铁律

- **任务书自带公共接口摘要，杜绝 N 路重复冷启动**：同波并发实施前，主会话将刚落地的公共底座路径、公开类/方法签名、\
**共享测试夹具与模拟服务构造签名**（如 `TestHarness` / 内存假服务）及关键契约摘要直接贴入任务书（或写一份轻薄接口速查单供直读），\
不让多个子智能体各自从零重读同一批公共源码与测试底座。
- **并发子智能体只编码与轻查，重测/构建收口主会话**：同仓并发子智能体默认只负责白名单文件编码与无锁单文件静态检查，\
**禁止**各自并发跑共享全局锁的重型测试/构建命令（如多路同时 `flutter analyze`/`flutter test`/`gradle`/`cargo`），跨页联调与集成测试统一收口回主会话一次跑。
- **同波按体量均衡拆分（含回归测试对齐），防单兵长尾拖垮全队**：单波并发各路任务体量保持均衡，跨多页或重状态机模块拆成独立子域；\
**旧回归测试对齐涉及超过 2–3 个大测试文件时同样按文件分组并行拆路，并在任务书直接附带精确失败用例名/行号**，\
避免出现单路 30+ 轮或 30 万+ 上下文的超重长尾。
"""

WORKFLOW_RULE_CONTENT = """---
trigger: always_on
---

<!-- docs-harness:managed-host-rule:workflow -->
# Docs Harness 工作流

- 只用当前会话实际提供且获准的工具。已有加速器路由时沿用其工具选择，不重复执行。
  无对应工具时使用原生搜索、读取、编辑和命令，无须安装插件。
- 沿用项目或工具已有的调查步骤，不重复跑。无指引时，简单故障直接验证，复杂故障复用索引和已读证据，
  从真实入口核实分支、边界和消费者，区分可达调用和候选定义。跟踪同一输入的不变量，找首次偏差，
  用成本最低且预期不同的观察区分竞争解释。证据充分即停。
- 区分实证、推测、待测与候选改进。无法解释全部现象就保留缺口，给最小判别实验，不虚报指标。
  优先复用已存在的能力，未证明必要不加层或额外模型调用。只修共因，验证原例和同类。
- 排查跨模块、跨端桥接、状态机或队列链路缺陷并给出方案时，顺着“入口判定 → 上下文/历史拼装 → 队列与并发锁 → 状态复位”顺带检查整条链路是否存在其他独立隐藏缺陷（重点关注上下文漏传、并发抢锁、状态残留与分支优先级冲突）；查实后按严重度分级汇报，交由用户决定是否顺手一并修复，不擅自扩大修改范围。
- 涉及产品行为变化或需求方案时，先明确本次改变了哪一条产品一致性规则，再横向扫查共享该规则的伴生面（配对操作、多入口/视图、数据全生命周期、配套文案与状态反馈），逐项列明「必须同步（含验证）/ 本次不动（含不冲突依据）/ 待用户拍板（含影响）」；必要产品联动属于完整交付，不算擅自扩改，独立重构与顺手优化才需另问。
- 编写或验收跨层/配置/契约测试时，遵守四准则：真实来源（取生产方完整产物，不手捏残缺字段）、真实边界（经过线上实际转换/适配/消费入口）、独立预期（按产品合同断言最终结果，重注原缺陷时测试必失败）、诚实分层（启动/迁移覆盖真实初态，禁以双边互 Mock 宣称闭环，未测边界写入未覆盖项）。
- 先列出接口、实现与测试依赖，独立读取可并行。没有阅读路由时，已知范围直接读，
  预算内的短文件（≤300 行）一次读完，陌生长文件先用可用的 quick_outline 或原生符号搜索定位再分段读。
- 大范围搜索先列文件或计数，再限定路径和结果量取正文。批量检查只合并独立任务，
  默认保留简明结果，共用 SDK 或构建锁的命令串行执行。
- 编辑成功后再启动依赖该改动的验证，或使用有顺序保证的内联验证。相同用例连续失败两次先追踪完整调用链。
- 跨模块、高风险或需确认后开工的正式落地方案，必须先落盘方案文件（如 `docs/plans/<任务>.md` 或带反馈标记的方案文档）再交付确认，由确定性治本门禁把关，不在聊天正文裸写长方案。
- 阶段切换时按上下文余量决定是否压缩，复用已有审查证据。按宿主收尾规则汇总改动，避免重复检查。
"""

WINDOWS_GUI_LAUNCH_RULE_CONTENT = """---
trigger: always_on
---

<!-- docs-harness:managed-host-rule:windows-gui-launch -->
# Windows 真实桌面 GUI 与系统托盘启动约束

- 在 Windows 上，内置终端工具 `run_command` 运行于隔离桌面层（非用户可见的 `WinSta0\\Default` 主桌面）：\
凡是面向用户交互体验的可见桌面窗口、Electron 应用或系统托盘程序，**严禁**使用 `run_command` 直接启动\
（否则窗口与托盘落在隐藏隔离桌面不可见，且占用本机端口）。
- 需要为用户拉起可见 GUI / 托盘联调时，二选一：
  1. 若环境已安装连接在真实主桌面会话的 `agent-desktop` MCP：先在 `run_command` 完成无头编译预热，\
再通过 `desktop_launch` 启动（注意：① 不在启动参数或环境数组中硬编码任何密钥/token；\
② Windows 上 `desktop_launch` 遇到已在运行的同名映像如 `node.exe`/`cmd.exe`/`powershell.exe` \
会直接 attach 而不新建进程，启动脚本应使用 `--detach` 脱钩模式配合未运行的系统工具如 `forfiles.exe` \
并显式设 `timeout: 20000`，避免无窗口常驻进程触发 3 分钟超时）；
  2. 确认相关端口空闲后，给出最短启动命令交由用户在自身终端执行。
- Windows 端口占用探测统一使用 `netstat -ano`（毫秒级），禁止使用慢速的 PowerShell `Get-NetTCPConnection`。
- 后台无头自动化验证（单测、构建、隐藏窗口截图回归）仍走 `run_command` 后台执行，不弹前台窗口。
"""

OUTPUT_RULES_CONTENT = """---
trigger: always_on
---

<!-- docs-harness:managed-host-rule:output-rules -->
# 默认输出规范（通俗表达、图表与原型展示）

面向用户回复（解释问题、排查原因、汇报进展、给出方案、演示原型、任务收尾）时，统一遵循以下输出规范（用户明确要求展开源码、行号、命令或技术细节时除外）：

## 1. 表达口径（通俗产品/用户语言）
- **先说人话结论**：直接讲清“遇到了什么现象、为什么会这样、准备怎么解决、对使用体验有什么影响、\
需要用户拍板什么”，复杂技术机制优先用日常类比说透；一句只说一件事，同一概念全文同叫法。
- **保留关键文件名，隐藏其余技术黑话**：需要定位时可保留少量关键文件名链接方便用户点开，\
正文默认不出现函数名、变量名、类名、代码行号、端口/CLI 参数、原始日志片段和终端命令；\
必须提到某个模块或概念时，直接翻成用户能懂的业务叫法。
- **查实不降级，技术证据默认收起来**：内部仍须查源码、跑实测并标明「已查实」或「推测」\
（图、卡片和网页里的判断同样标明证据等级）；有改动时的排查链路、改动路径、验证命令与退出码\
统一写入收尾记录文件，纯问答或排查默认只写人话结论，用户追问再展开。
- **方案只讲效果、边界和选择**：把技术改动翻译成“改完体验怎么变好、有哪些风险或限制、推荐选哪一项”。

## 2. 呈现形式与图表
- **按使用目的从轻到重选形式**：一句话能答完用 1–3 行纯文字；要拍板用带推荐的编号选项（支持点选时用点选）；\
线性步骤用编号列表；对比用表格；逐条筛选用交互网页；看改动细节才给代码/diff/截图；教别人先出脚本与费用预估再出视频。
- **图表与可视化**：用户表示没看懂/要全貌/问模块怎么配合，或存在三方以上交互、分支/状态变化、分阶段条件时主动出图\
（先一句结论，再给图，图后最多补 3 条前提/边界）。在 Antigravity 中优先使用声明式 Mermaid 图表或 \
`scripts/harness.py view` 生成 HTML，不手算坐标；必须手写 SVG 时渲染后截图核对箭头落点与文字不溢出。

## 3. 交互原型（Antigravity 右侧全幅面板映射）
- 对应 Docs Harness 通用规范中「原生全幅/侧栏预览面板优先」一档，在 Antigravity 中具体落到 **Antigravity 右侧 Artifact 全幅面板**：\
在当前会话 `<Artifact Directory Path>` 下成对生成独立 Artifact（`<feature>_review_spec.md` 评审文档 + \
`<feature>_prototype.html` 单文件可点击原型，`ArtifactMetadata: { UserFacing: true, RequestFeedback: false }`；\
启用 Docs Harness 的项目同步留档 `.docs-harness/views/<task>-prototype.html`）。
- 回复中直接给出成对的 Artifact Markdown 链接供右侧全幅面板打开交互操作，**严禁**使用 `<agent-embed>` 内联进狭窄聊天流裁切高度，\
也无需另起本地浏览器服务；原型内置多状态切换与双视口预览（复杂评审按需采用三段式结构），正式编码禁复制原型内联样式。
- **原型交付前必过无头截图 + 视觉总监预审（严禁未审先交粗糙初稿）**：首版与每次改版原型呈交用户确认前，必须在后台无头渲染截取桌面/移动双视口及关键状态图\
（Web/HTML 优先 `airweb` 无头模式，零抢焦；截入 `.docs-harness/views/<task>-prototype-shots/`），先跑 `python3 scripts/harness.py runtime inspect` 做 0.3 秒本地像素体检，\
再委派 `invoke_subagent(TypeName="research", Role="产品视觉总监", Model="flash", ...)`（优先使用 `.docs-harness/inputs/<task>-prototype-review-prompt.md`）按分端风格、项目 Token 与六维红线盲审；\
若存在任何 `P0`/`P1` 视觉、布局、对比度、溢出或粗糙草稿问题，必须走局部补丁修复重截并 `send_message` 复用同一视觉总监会话增量复核至 `approved`（最多 2–3 轮）后，才把原型链接呈交给用户确认。
- **先对齐真 UI、局部精修、大原型隔离主上下文**：已有项目改造画第 1 版原型前先对齐现有真实 UI 结构，避免画通用皮整版返工；\
已有原型二次精修一律局部补丁修改，**严禁**整文件覆写；已派只读 UI 规格调研子智能体时先等回传再落原型不抢跑；\
**多屏/多状态或预计多轮迭代的交互原型默认委派独立可复用子智能体落盘与精修**\
（首版 `invoke_subagent(TypeName="self", Role="交互原型工程师")` 写 `.docs-harness/views/<task>-prototype.html` 并完成无头截图与视觉总监预审通过后同步到父会话 Artifact 路径，\
后续改版与无头截图复核一律 `send_message` 复用该子智能体做局部补丁，主会话只审摘要与链接，不将数千行 HTML 源码或原型走查截图灌进主对话历史）。

## 4. 任务收尾分流
- 有改动的任务收尾按「结果 → 要你定 → 你没要求的改动 → 局限」四块写给用户做决定，\
最后一行只给收尾记录路径；没有改动的问答或只读检查不套四块、不写记录。
"""


@dataclass(frozen=True)
class HostRuleSpec:
    """单条受管宿主全局规则规格。"""

    filename: str
    content: str
    windows_only: bool = False


ANTIGRAVITY_MANAGED_RULES: tuple[HostRuleSpec, ...] = (
    HostRuleSpec(
        filename="docs-harness-antigravity-subagents.md",
        content=ANTIGRAVITY_SUBAGENTS_RULE_CONTENT,
        windows_only=False,
    ),
    HostRuleSpec(
        filename="docs-harness-output-rules.md",
        content=OUTPUT_RULES_CONTENT,
        windows_only=False,
    ),
    HostRuleSpec("docs-harness-workflow.md", WORKFLOW_RULE_CONTENT),
    HostRuleSpec(
        filename="docs-harness-windows-gui-launch.md",
        content=WINDOWS_GUI_LAUNCH_RULE_CONTENT,
        windows_only=True,
    ),
)

# 已被统一规则替代的旧受管规则：(文件名, 受管标记)，仅当标记匹配时自动清理，绝不误删用户手写规则。
RETIRED_ANTIGRAVITY_MANAGED_RULES: tuple[tuple[str, str], ...] = (
    ("docs-harness-plain-language.md", "<!-- docs-harness:managed-host-rule:plain-language -->"),
)

# 已知历史受管规则的 LF 归一化 SHA-256 指纹：仅当磁盘内容精确匹配历史受管版本时才自动升级，
# 哪怕保留了受管标记但经用户微调过的内容一律保留不覆盖。
KNOWN_MANAGED_RULE_SHA256: dict[str, frozenset[str]] = {
    "docs-harness-antigravity-subagents.md": frozenset({
        "d53795a3602a2ddaa7daad78b9f7d87855ac9ecebf0348aed3e8171d31c2fe52",
        "f1ab652a3d8bc966476b8480a227667b9f1ff3e13bec88808b151c3aaa432ef3",
    }),
    "docs-harness-output-rules.md": frozenset({
        "261c33cf72752f96e75f02dc253a98d9a4c0fba77dbb4b3fe4c459e02880ab73",
        "4b5a698e49c440bf0788878b9316bdd97efa8ae89d06da9419cd06ae2ca07cf6",
    }),
    "docs-harness-workflow.md": frozenset({
        "8fd66b3f982999032c79c199c2ce7bb1ef7946489c1697ed109e91e8261d9be0",
        "87decb5c5155a871e8ca48079d2b57239c2f35be9e60a6b99ab0851bb10c2c2f",
        "7d8095ff181ab99d7e9d5a743ca26c1273cc3668f0374c1c208d497cd398976b",
    }),
    "docs-harness-windows-gui-launch.md": frozenset({
        "c1d3ab27083aa2c317a7461808bda6f6130e81b52a467bf947bea2787f78ecf1",
    }),
}


def _normalized_sha256(raw: bytes) -> str:
    normalized = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return hashlib.sha256(normalized).hexdigest()


def antigravity_rules_dir(home: Path) -> Path:
    return home.joinpath(*ANTIGRAVITY_RULES_RELATIVE)


def _selected_antigravity_rules(*, is_windows: bool | None = None) -> list[HostRuleSpec]:
    win = (os.name == "nt") if is_windows is None else is_windows
    return [rule for rule in ANTIGRAVITY_MANAGED_RULES if (not rule.windows_only) or win]


def planned_host_rule_paths(
    host: str,
    home: Path,
    *,
    is_windows: bool | None = None,
) -> list[Path]:
    """返回指定宿主在当前平台下计划写入的用户级规则文件路径。"""
    if host != "antigravity":
        return []
    rules_dir = antigravity_rules_dir(home)
    return [rules_dir / rule.filename for rule in _selected_antigravity_rules(is_windows=is_windows)]


def install_host_rules(
    host: str,
    home: Path,
    *,
    is_windows: bool | None = None,
    notes: list[str] | None = None,
) -> tuple[list[str], list[str]]:
    """幂等写入指定宿主的用户级受管全局规则，返回 (全部规则路径, 本次改动路径)。"""
    if host != "antigravity":
        return ([], [])
    rules_dir = antigravity_rules_dir(home)
    if any(path.is_symlink() for path in (rules_dir, rules_dir.parent, rules_dir.parent.parent)):
        if notes is not None:
            notes.append(f"规则目录包含符号链接，已跳过 {rules_dir}。")
        return ([], [])
    paths: list[str] = []
    changed: list[str] = []
    for rule in _selected_antigravity_rules(is_windows=is_windows):
        dest = rules_dir / rule.filename
        paths.append(str(dest))
        expected = rule.content.encode("utf-8")
        expected_fp = _normalized_sha256(expected)
        if dest.is_symlink() or dest.exists():
            if not dest.is_symlink() and dest.is_file():
                current_bytes = dest.read_bytes()
                current_fp = _normalized_sha256(current_bytes)
                if current_fp == expected_fp:
                    continue
                if current_fp in KNOWN_MANAGED_RULE_SHA256.get(rule.filename, frozenset()):
                    atomic_write_text(dest, rule.content)
                    changed.append(str(dest))
                    continue
            if notes is not None:
                notes.append(f"保留已有自定义规则或非普通文件，未写入 {dest}。")
            continue
        atomic_write_text(dest, rule.content)
        changed.append(str(dest))
    for filename, marker in RETIRED_ANTIGRAVITY_MANAGED_RULES:
        retired = rules_dir / filename
        if retired.is_symlink() or not retired.is_file():
            continue
        try:
            text = retired.read_text(encoding="utf-8")
        except OSError:
            continue
        if marker in text:
            retired.unlink()
            changed.append(str(retired))
    return (paths, changed)
