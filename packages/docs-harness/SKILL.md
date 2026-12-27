---
name: docs-harness
description: "默认不介入普通任务；仅按需提供项目知识、方案模板和真实验收记录。"
metadata:
  version: 2.46.5
  status: active
---

# Docs Harness

Docs Harness 是可选的项目辅助能力，不是每个任务必须经过的工单系统。

## 默认规则

- 普通问答、只读检查、代码修改、构建和测试由 agent 直接完成。
- 默认不运行 `run`、`context`、`progress` 或旧 `verify`，不创建任务包，不生成 Gate，不自动加载知识或方案。
- 用户明确说“不使用 Harness”时，必须直接执行；不得暗中恢复旧流程。
- 不在没有证据或没有明确维护任务时自动更新 Knowledge、ADR、Changelog、TODO 或质量账本。
- 改动涉及用户可见行为、接口契约或版本发布时更新 CHANGELOG；任务产生待跟进事项时登记 TODO；不满足触发条件则不更新。
- 下游项目内 assets-check / plan check 报出引擎自身缺陷（误判、漏报、报错缺少下一步指引等）时，收尾必须评估是否值得开上游补丁任务：值得修的登记到项目 TODO.md（附复现命令、期望行为与涉及版本），不得直接改动下游已安装的引擎副本；补丁任务由用户在上游 docs-harness 仓库主动开启。

## Knowledge 生命周期

只有缺少的项目事实会改变目标、范围、方案或验收时才启用。

优先级：当前源码和运行态 → 相关 ADR/架构文档 → 项目知识摘要 → 历史记录。找到足够事实后立即停止，不全量加载文档。

```bash
python3 scripts/harness.py knowledge query --target . --query "<缺少的具体事实>" --json
```

模型只消费 `facts`、`refs`、`constraints`、`conflicts` 和 `omitted`。`constraints` 来自活跃 ADR 的 `decision`；`facts[].source_ok=false` 表示来源文件已不存在，事实应视为过期。候选、评分、收据与检索历史不进入任务上下文。需要沉淀可复用事实时，使用 `knowledge create`；事实变化用 `knowledge update`，废弃/替代用 `knowledge settle`，收尾用 `knowledge check`。每条事实必须有项目内 `source_refs`，不得凭猜测自动写入。

## 按需方案（Harness Plan）

简单任务不生成方案。用户要求方案，或任务复杂、跨模块、高风险、验收路径需提前设计时，走 **Harness Plan**（`plan select` / `plan create`），**不是** IDE 自带的 Plan 聊天模式。先按实际修改面选择模板：

```bash
python3 scripts/harness.py plan select --target . \
  --complexity complex --surface architecture --json
```

- `none`：直接执行（跨多批、跨会话交接或防压缩清单写入 `.docs-harness/tasks/<task>.md` 并运行 `checklist check`）；
- `brief`：目标、范围（全量改动路径与下游消费链）、关键步骤、约束与已知陷阱、可执行验收方案（含验证层级）；
- `full`：完整通用模板（必填 `constraints` 约束与已知陷阱、结构化 `verification_scope`、**流程图** `process_flowchart` 与 **体验/操作者路径** `ux_journey`），加一个主领域 Profile；
- Profile：`general|frontend_ui|backend_service|bugfix|architecture|migration_release`。

所有 `full` 方案均须填写结构化 `verification_scope`（`mode`、`commands`、`reused_passed_evidence` 及可选 `layers`）与必填 `constraints`；`full + bugfix` 额外必填 `affected_modules`、`full_regression_trigger` 和 `failure_attribution`。默认选择 `affected_modules`；`repository_full` 只接受跨模块、公共契约、共享基础设施、依赖/共享夹具或发布门禁原因码。以上字段均进入 `execution_projection`。

所有 Full Plan 必须填写 `acceptance_required=true|false` 与单字段
`knowledge_impact=updated|unchanged`。Acceptance 创建后由 Harness 自动登记到
`Plan.acceptance_refs[]`；任务按 Knowledge → Acceptance → Plan 顺序结算。

用户明确指定模板时优先采用。前后端等复合任务仍只有一份主方案，次级 Profile 只补会改变执行或验收的字段。

模型按选择结果生成内容 JSON 后，由 Harness 校验并冻结。也可以跳过单独的 selection 文件，直接给选择参数：

```bash
python3 scripts/harness.py plan create --target . \
  --level full --profile architecture --complexity complex \
  --content <content.json> --output docs/plans/<plan>.json --json
```

需要保存选择时，`plan select` 会输出 `content_template`（允许字段的填空骨架）与 `selection_ref`。`plan create --selection` 仍接受 `selection_ref` 或项目内 JSON 文件。

命令会同步生成同名 Markdown 并维护 `docs/INDEX.md`。`execution_projection` 是该方案的完整 `content`，不是筛选后的子集；长任务在上下文压缩后可用 `plan show` 重新读取：

```bash
python3 scripts/harness.py plan show --target . \
  --plan docs/plans/<plan>.json --json
```

`plan show` 返回冻结 `content`、`execution_projection`、状态、关联验收与治理数据；手写方案返回 Markdown 正文。`plan list` 只读列出活/归档方案。`plan amend` 除整包 `--content` 外支持 `--patch`（浅合并）和 `--dry-run`；Full Plan 可选 `progress.remaining_steps` 让 `plan check` 按进度判断。任务收尾必须运行：

```bash
python3 scripts/harness.py plan settle --target . \
  --plan docs/plans/<plan>.json --status implemented \
  --governance-input <plan-governance.json> --json
```

废弃或被替代时改用 `--status deprecated`，可追加 `--replacement <plan.md>`。

无伴随 JSON 的手写方案同样直接 `plan settle`：只改横幅与归档，不做治理终验、不接受 `--governance-input`，不得为结算手工补造冻结 JSON。关键符号已全部落地但仍在推进的部分交付方案，按 `plan check` 的 WARN 提示把横幅改为 `状态：有效-部分交付（YYYY-MM-DD 核对）`，30 天内不再提示。

## 风险与授权边界

Git 写入、删除、发布、安装和外部系统写入等高风险动作完全使用 agent 原生授权与沙箱。不得调用第二套 Harness Gate、preflight 或授权流程。

## Acceptance 生命周期

复杂任务先用 `acceptance create` 建立目标并可关联 Plan/Knowledge，再把真实结果按 `criterion_id` 写入：

验收按修改面选择最低成本但能直接覆盖用户目标的真实流程：

- L1：lint、类型、编译、静态合同；
- L2：聚焦测试或仓库级全量测试行为；
- L3：本地应用或服务真实流程；
- L4：构建、包或安装产物；
- L5：真实设备行为，或权限、硬件等本地无法自动操作、需用户确认的结果。

改动产生运行态行为（页面、接口、应用、命令或安装流程）的任务完成后，agent 必须自己在模拟器/本地联调中走完功能、视觉与交互走查（可用 mock 数据），确认流程正常且体验对用户友好，发现不友好直接重新优化并复验；纯文档、只读或不改变行为的任务只做与改动对应的验证；仅本地确实无法运行的层才准备最低成本环境交用户最短确认。

```bash
python3 scripts/harness.py acceptance create --target . \
  --input <target.json> --output docs/acceptance/<task>.json --json

python3 scripts/harness.py acceptance amend --target . \
  --acceptance docs/acceptance/<task>.json --input <target.json> \
  --reason "<修订原因>" --json

python3 scripts/harness.py acceptance record --target . \
  --input <acceptance.json> --acceptance docs/acceptance/<task>.json --json
```

`acceptance amend` 只在资产仍为 pending 且尚无任何记录时可用，输入形状与 create 相同，不得改 plan_ref，支持 `--dry-run`。`acceptance show`、`acceptance list`、`knowledge show`、`adr show` 是只读查询；`acceptance record/settle` 也支持 `--dry-run`。`acceptance record` 带 criterion_id 时必须带 `--acceptance`；不带资产的独立记录只写入本地 Runtime，payload 会返回 `persisted_to=runtime`、`linked=false` 与 warning，不进入 `docs/acceptance/`，也不计入 Plan 验收。

Contract Check、Behavior Acceptance 和 User Acceptance 必须分开。Behavior Acceptance 使用 `evidence_layer=focused_test|repository_full_test|local_runtime|package_or_install|real_device`，并固定映射到 L2/L2/L3/L4/L5；任一层不得替代另一层。失败必须用 `failure_attributions[]` 分项记录 `change_related|unrelated|pre_existing|environment|flaky`、阻断性和证据。结项后重验必须显式 `--reaccept`；只有收到用户明确确认后才能用 `--user-confirmed` 登记 User Acceptance 通过。最后运行 `acceptance settle` 与 `acceptance check`。方案废弃或工作迁出本仓库时，未完成的验收用 `acceptance settle --status deprecated --replacement <去向>` 归档，不记成 passed 或 failed。`plan settle --status implemented` 要求至少一份 passed 或 failed 的已结项 Acceptance；只有 deprecated/superseded 的验收集合不能证明已实施。

## 运行态验证

产生运行态行为（页面、接口、应用、命令或安装流程）的任务，收尾前建立运行态证据包并通过硬校验：

```bash
python3 scripts/harness.py runtime check --target . --packet <path> --json
```

复杂或 UI 交付放 `docs/runtime-verification/<task>/packet.json` 并随仓库提交，`risk=complex`；普通小改动放 `.docs-harness/runtime/<task>/packet.json`，`risk=simple`。证据文件放同目录 `evidence/`。证据包必须写真实环境与启动/数据准备、用户流程、状态矩阵、数据场景、UI 至少两个视口的截图与视觉/交互/文案/可访问性观察、对抗性探测，以及缺陷“首次失败 → 修复 → 复验通过”的迭代；mock 数据要写明原因和不能证明的限制。检查器拒绝空泛观察、缺失证据、状态漏项、单视口 UI、无对抗探测和未闭环修复，详见 `docs/contracts.md` 第 4b 节。它不启动应用、不截图，也不能替代真实用户验收。

大任务/发版级实机全量闭环：先通过 `acceptance create` 声明顶层 `live_e2e` 块（真实依赖、测试环境、隔离与清理、重部署方式、单缺陷熔断上限 `max_fix_rounds` 默认 3、执行前确认门 `confirm_before_run` 默认 `true`）及每条实机标准的 `pass_criteria`/`fail_criteria`，冻结并渲染清单后默认停下等用户确认再进真实测试环境；运行态证据包带 `acceptance_ref`、`flows[].criterion_id`、`iterations[].deploy_ref` 与终轮 `rechecked_criteria`，由 `runtime check` 硬拒 `mock=true`、漏测任一实机标准、修复后未重部署或终版未回归，并由 `acceptance record/check` 与 `assets-check` 联动放行。

前端前置设计简报、交互原型与产品视觉总监审查：所有 UI/封面/插图任务在动手画原型、写生图提示词与写代码前，先运行 `runtime init [--style <ios_hig|android_material|mobile_adaptive|desktop_native|web_app|cover_editorial|illustration_asset>]`（省略 `--style` 时按运行面与 `ios/`/`android/` 目录自动匹配），自动有界探测项目既有设计 Token 文件并在 `.docs-harness/inputs/<task>-frontend-design-brief.md` 生成前置设计规范（视觉素材风格自动切换为 AI 生图提示词 6 条编译铁律与高清+400px 缩略/暗底双图预设，强制画芯与排版解耦）；新增页面、核心弹窗、大改布局/交互流或视觉改版时，先按该规范输出可点击单文件 HTML 原型（内置多状态切换与双视口预览，按宿主能力优先全幅面板呈现并同步留档 `.docs-harness/views/<task>-prototype.html`）；**原型呈交用户确认前，必须先在后台无头渲染截取双视口与关键状态图（`.docs-harness/views/<task>-prototype-shots/`），运行 `runtime inspect` 体检并按 `.docs-harness/inputs/<task>-prototype-review-prompt.md` 委派轻量档只读「产品视觉总监」盲审、局部修清 P0/P1 至 `approved`**，再等用户确认推进方案（`frontend_ui` 模板 `interactive_prototype` 必填；局部文案/小样式修正与纯封面插图豁免）；复杂 UI/视觉素材成图后先跑 `runtime inspect` 0.3 秒本地确定性像素体检（拦白/黑屏废图、尺寸错配、漏底与封面出血爆框），再将体检摘要贴入 `.docs-harness/inputs/<task>-visual-director-prompt.md`（仅填纯业务目标，禁夹带代码解释与诱导语），原样委派轻量快速档只读子智能体（如 Antigravity 默认 `Model="flash"`，禁临场写像素脚本；打回第 2/3 轮必须复用原会话增量复核）实读 `evidence/` 下双图并抽查项目 Token，依次填写逐图复述（`screenshot_observations`）、端风格与 Token 一致性（`style_profile`、`token_compliance`）、同源六维核查（`dimension_checks`）与严格分级裁决（纯 `P2` 放大镜微瑕放行不打回，最多 2–3 轮）记入 `ui.visual_review`（关联 `acceptance_ref` 的 UI 包必填且终态须 `approved`，无读图/子智能体能力的宿主诚实声明 `fallback_self` 与 `fallback_reason`）。

验证默认后台执行：单测、构建和静态检查放后台进程，UI 用隐藏窗口或离屏渲染，模拟器用 headless；不得弹窗、抢焦点或自动打开文件夹。只有真实硬件、系统权限、原生弹窗等无法后台的层才上前台，并须提前说明、收尾记录；分层做法与前台例外协议见 `docs/contracts.md` 第 4c 节。

## 输入形状

四类资产输入 JSON 必须携带各自 `schema_version` 与注册字段；校验失败时报错直接附期望形状。各输入 JSON 的完整字段形状、示例与按状态必填规则统一见 `python3 scripts/harness.py <cmd> --help`：`knowledge create|update` → `docs-harness/knowledge-input/v1`，`acceptance create|amend` → `docs-harness/acceptance-target-input/v1`，`acceptance record` → `docs-harness/acceptance-input/v3`，`adr create|amend` → `docs-harness/adr-input/v1`，`plan settle --governance-input` → `docs-harness/plan-governance-input/v1`；`plan create --content` 字段动态，以 `plan select` 输出的 `fields` 为准。

## ADR

ADR 只用于会长期约束架构边界、公共接口、兼容、安全、数据或基础设施的决策。主 agent 是唯一写作者，通过 `adr create` 登记；定稿后不得手改，内容修正用 `adr amend`（必填 `--reason`）。复杂、高风险或跨模块决策可以使用只读子智能体复审替代方案、兼容、迁移、回滚和验收，但子智能体不直接写 ADR。决策失效时用 `adr settle --status deprecated|superseded`（superseded 需 `--replacement`）归档，后续新决策通过 `supersedes` 记录取代关系。

## 2.0.0 迁移边界

旧控制流程已经移除，不存在兼容入口。旧命令和 `--legacy-opt-in` 不属于 2.x CLI；升级旧项目时先读取 `docs/migrations/v2.0.0.md` 并运行 preview，只清理可证明归属的旧工件，项目文档和归属不明内容必须保留。

升级 pre-2.0 项目必须使用当前来源包中的控制器，不能使用目标项目尚未升级的旧控制器。

## 项目安装

```bash
python3 <docs-harness-source>/scripts/harness.py project init --target <project> --json
python3 <docs-harness-source>/scripts/harness.py project init --target <project> --apply [--host <antigravity|claude-code|codex|qoder|zcode|deepseek-harness|skip>] --json
python3 <docs-harness-source>/scripts/harness.py project upgrade --target <project> --json
python3 <docs-harness-source>/scripts/harness.py project upgrade --target <project> --apply [--host <antigravity|claude-code|codex|qoder|zcode|deepseek-harness|skip>] --json
python3 scripts/harness.py project upgrade --target . --source <docs-harness-source> --apply --json
python3 scripts/harness.py project check --target . --json
python3 scripts/harness.py project diff --target . --json
python3 scripts/harness.py project uninstall --target <project> --json
python3 scripts/harness.py project uninstall --target <project> --apply --json
python3 scripts/harness.py plan check --target .
python3 scripts/harness.py assets-check --target . --strict
python3 scripts/harness.py report init --target . --task <task> [--packet <packet>]
python3 scripts/harness.py report check --target . --path .docs-harness/reports/<report>.md
python3 scripts/harness.py report closeout --target . --path .docs-harness/reports/<report>.md [--packet <packet>] [--strict]
python3 scripts/harness.py checklist check --target . --path .docs-harness/tasks/<task>.md
python3 scripts/harness.py plugin audit [--ref <tag>] [--source-dir <dir>] --json
python3 scripts/harness.py plugin upgrade [--apply] [--ref <tag>] [--source-dir <dir>] --json
python3 scripts/harness.py usage report --target . --days 30 --json
python3 scripts/harness.py self-test --target .
```

fresh init 写入受管入口、控制器、资产模块、方案模板、git 钩子和 `project-config/v13`，并初始化 Plan/Knowledge/Acceptance/ADR 四类空目录、archive 与独立索引区块，缺失时生成项目级 CHANGELOG.md、TODO.md、README.md 骨架（已存在绝不覆盖）；不安装旧规则，不生成项目事实或验收结论，不自动启动后台治理 Job，不提交、不推送、不发布。upgrade 是单向迁移：先预览，再补齐四类体系并清理所有权明确的旧规则、知识地图、受管版本区块和旧 Runtime，同时保留四类用户资产、项目正文、质量账本以及已修改或归属不明文件。`project init/upgrade --apply` 默认只读探测宿主。仅显式选择 `--host antigravity` 时安装或刷新宿主钩子与全局规则（配额、输出、工作流和仅 Windows 的桌面规则），不依赖、安装或更新任何加速器。只有用户明确选择旧 agy-fast 时才使用 `plugin audit` 和 `plugin upgrade --apply`，保留禁用与手写规则。

安装态可用 `project check` 核对版本、指纹、方案结构与 Git 交付状态，`project diff` 只读列出与来源包的漂移；两者不做任何写入。`project uninstall` 先预览再删除所有权明确的受管程序，项目方案、质量账本和用户正文一律保留。`plan check` 是 Plan 域文档可发现性检查；收尾统一使用 `assets-check`，pre-commit 使用 `--fast`，CI 使用 `--strict`；`assets-check` 默认只显示 WARN 摘要与 5 条预览，`--verbose` 查看全部。`report check` 校验收尾报告五项字段；`checklist check` 按双模式校验 `.docs-harness/tasks/` 进度清单；`usage report` 聚合真实失败率、WARN 率与报告完整率。缺失资产结构返回失败并提示先运行 init/upgrade。`self-test` 运行内置自检。init、upgrade、uninstall、check、diff 必须使用来源包或安装态中版本不低于目标的控制器；upgrade 不能从模板已缺失或滞后的项目内副本取得来源；从项目内安装副本运行 init/upgrade 时必须用 `--source` 显式指定同版本完整源包，跨版本升级必须直接运行源包内的控制器。
