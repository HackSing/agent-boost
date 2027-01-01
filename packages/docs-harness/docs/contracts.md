# Docs Harness 产品合同

本文件只描述当前能力。1.x 的 Run、Gate、Evidence、Verify、Readmission、规则和后台 Job 已从可运行合同移除；旧项目统一按 [2.0.0 单向迁移指南](migrations/v2.0.0.md) 升级。

## 1. 默认合同

普通任务不经 Harness 流程直接执行；"直接"指不走 Harness，不约束主 agent 是否拆分或委派。默认不调用 Harness，不创建任务包，不生成 Gate，不自动加载知识或方案，也不建立任务遥测。

需要停下来等用户的只有受管入口写明的确认点、用户另有要求与宿主原生授权提示三种情况；其余步骤直接继续，进度说明与下一步动作同一条消息给出，不以阶段汇报或"是否继续"的征询收尾（2.19.0）。

用户明确关闭 Harness 时必须尊重。Harness 未安装、不可用或全部可选能力关闭时，普通问答、只读检查、代码修改、构建和测试仍能完整进行。

2.8.0 保留四组相互独立、可串联的按需资产能力，并增加统一检查入口：

```text
knowledge create | update | query | settle | check
plan select | plan create | plan show | plan list | plan amend | plan settle | plan check
acceptance create | amend | record | settle | check
adr create | adr amend | settle | check
assets-check [--fast] [--strict] [--verbose]
report init --task <任务名> [--packet <证据包>] [--force]
report check --path <报告>
report closeout --path <报告> [--packet <证据包>] [--strict]
checklist check --path <清单>
```

`--dry-run` 支持 `plan create/amend` 与 `acceptance create/amend/record/settle`，只校验并返回 `dry_run_valid`，不写任何文件；其他动作带上它以 `dry_run_unsupported`（退出码 2）拒绝。

## 2. 按需知识合同

### 2.1 触发条件

只有缺少的项目事实会改变目标、范围、方案或验收时，才调用 `knowledge query`。当前源码、符号、运行态和真实产物优先于知识摘要；已经能从当前真源回答时立即停止。

### 2.2 输入

- `--query`：具体缺失事实，必填；
- `--scope`：可选项目内范围；
- `--limit`：1–10 条；
- `--max-chars`：500–12000 字符。

默认排除 `docs/plans/`、`docs/knowledge/`、`docs/reviews/` 和 `docs/history/` 的普通文档扫描；受管 Knowledge JSON 由结构化查询器优先读取，历史目录不参与候选。

### 2.3 模型可见输出

```json
{
  "mode": "knowledge_assist",
  "facts": [{"text": "...", "ref": "path:line", "source_ok": true}],
  "refs": ["path:line"],
  "constraints": [{"text": "ADR 标题：决策", "ref": "docs/adr/<name>.json"}],
  "conflicts": [],
  "conflict_check": "managed_knowledge_assets_evaluated",
  "omitted": {"count": 0, "reason": null},
  "source_priority": "current_source_and_runtime_remain_authoritative"
}
```

`query` 只读，当前源码和运行态仍高于所有 Knowledge 资产。受管事实先按 token 覆盖度排序（查询词全部命中的事实优先），再用剩余预算检索普通项目文档；`source_ok=false` 表示该事实的 `source_refs` 已有文件不存在，事实已过期。`constraints` 从活跃 ADR 的 `decision` 投影，最多 3 条、每条最多 300 字符。`omitted.count` 同时计入受管事实与文档片段因 limit/字符预算被跳过的数量。同一 fact id 在活跃资产中出现不同 statement 时，`conflicts` 必须显式返回。

### 2.4 Knowledge 资产生命周期

`knowledge create` 只接受 `docs-harness/knowledge-input/v1`，输出固定为 `docs/knowledge/<name>.json`。输入必须含单行标题、2–4 个关键符号、摘要和非空 facts；每条 fact 使用稳定 id、单行 statement 和至少一个项目内已存在的 `source_refs`。

JSON `docs-harness/knowledge-asset/v1` 是事实真源，Markdown 是可读投影，`docs/INDEX.md` 是发现入口。`knowledge update` 校验当前资产指纹后递增 revision，并保存上一修订指纹；手工篡改、证据缺失、同键冲突均由 `knowledge check` 失败关闭。

`knowledge settle --status deprecated|superseded` 将同名 JSON/Markdown 移入 archive、退出活索引并更新明确链接；superseded 必须提供有效 replacement。Harness 不在没有证据或没有明确维护任务时自动创建、修改 Knowledge。

归档移动跟随（2.27.0 起）：`plan settle --status deprecated` 与 Knowledge、ADR、Acceptance 的归档 settle 把 `<目录>/<名>.json|.md` 移入 `archive/` 后，活跃与归档 Knowledge 中 `source_refs` 指向这两个旧路径的引用（含 `:行号` 后缀）一并改为 archive 路径。只改引用，不改事实、revision 与时间戳；改后重封指纹、重渲染 Markdown 投影，被改写的 Knowledge JSON 列在 plan settle 的 `changed` 与其余三类 settle 的 `rewritten_source_refs`。提及旧路径的 Knowledge 指纹无效时不重封（重封会掩盖手工篡改），命令以该资产的指纹错误码失败，此时归档已经完成，修复该资产后按 archive 路径改引用。`plan settle --status implemented` 不移动文件，不触发改写。

## 3. 方案合同

### 3.1 选择维度

- `plan_level=none|brief|full`；
- `plan_profile=general|frontend_ui|backend_service|bugfix|architecture|migration_release`。

用户明确选择优先。自动选择只使用结构化的复杂度、实际修改面、跨模块程度、风险和“用户要求方案”信号，不从任务正文关键词猜模板。

- `none`：直接执行；
- `brief`：目标、范围（含改动文件与消费链）、关键步骤、约束与已知陷阱、可执行验收方案（含验证层级）；
- `full`：全面通用字段（含必填 `constraints` 与结构化 `verification_scope`），加一个主领域 Profile。

字段与任务无关时不出现，不填写空数组、“无”或“不适用”。复合任务仍只有一份主方案，次级 Profile 只补会改变执行或验收的字段。

### 3.2 冻结与执行

`plan select` 输出 `docs-harness/plan-selection/v3`：除 level/profile/fields 外，还包含 `contract_fingerprint`（只覆盖 level、profile、次级 Profile、模板版本与字段 id/required）和 `content_template`（允许字段的填空骨架）。`plan create` 可用 `--selection` 引用选择文件或 `selection_ref`，也可直接用 `--level/--profile/--complexity/--surface` 生成选择；只给非 general 的 Profile 时默认按 full 处理。`plan create` 只接受未篡改的 v3 选择、只含已注册字段的内容 JSON，以及 `docs/plans/<name>.json` 输出路径。所有 brief/full 方案必须提供单行 `title` 与 2–4 个唯一 `key_symbols`。

选择校验同时比对声明的 `contract_fingerprint` 与按输入实际 `fields` 重算出的合同指纹；删减必填字段、追加未注册字段或篡改 `required` 后即使重算 `selection_fingerprint` 也会以 `invalid_plan_selection` 拒绝，而模板文案（`guidance`/`label`）或 `reason` 变化仍保持兼容。必填文本字段拒绝布尔假值（仅 `acceptance_required` 合法为布尔值）与纯 `TBD`/`TODO`/`待定` 等空壳占位词。合同不一致时返回 `differences[]`（字段、期望值、实际值）。主 Profile 字段保持模板要求的 required；次级 Profile 字段默认 optional，按“只补会改变执行或验收的字段”填写。Full Plan 可选填写 `progress`（`completed_steps`/`remaining_steps`）：`remaining_steps` 非空时，`plan check` 不再因关键符号全部命中而提示“代码很可能已交付”。

成功结果同时写入冻结的 `docs-harness/plan/v3` JSON、同名可审查 Markdown，以及 `docs/INDEX.md` 受管区块内的状态/关键符号条目。`execution_projection` 是完整 `content`，不继承模板选择过程或候选讨论；`plan settle` 只做治理终验，不修改执行内容。v2 方案保持只读兼容且不回填新字段；已有不同内容的 JSON 或 Markdown 均失败关闭。所有 Full Plan 必须声明 `acceptance_required=true|false`、`knowledge_impact=updated|unchanged`、必填 `constraints`（约束与已知陷阱），以及结构化 `verification_scope`（可额外带 `layers[]` 验证层级声明）；`full + bugfix` 另要求 `affected_modules`、`full_regression_trigger` 与 `failure_attribution`：

```json
{
  "affected_modules": ["module-a"],
  "verification_scope": {
    "mode": "affected_modules",
    "commands": ["pytest tests/module_a"],
    "reused_passed_evidence": []
  },
  "full_regression_trigger": {
    "required": false,
    "reason_codes": [],
    "rationale": "影响分析未跨出 module-a"
  },
  "failure_attribution": {
    "categories": ["change_related", "unrelated", "pre_existing", "environment", "flaky"],
    "separate_non_change_failures": true,
    "evidence_required": true
  }
}
```

`repository_full` 只接受 `cross_module_change|public_contract_change|shared_infrastructure_change|dependency_or_shared_fixture_change|release_gate` 原因码；`affected_modules` 模式必须声明 `required=false` 且不得携带全量原因码。上述四项进入 `execution_projection`，其余模板选择过程、候选讨论或控制器状态不进入执行上下文。

`plan amend`（2.29.0 起）接受 `--plan docs/plans/<name>.json`、`--content`（与 create 相同形状的整包 content JSON）与单行非空 `--reason`。仅活路径、横幅仍为「有效」类、且未写入 `governance_settled_at` 的受管冻结方案可 amend；归档、已实施/已废弃横幅与手写方案（无冻结 JSON）拒绝。可以修改 `acceptance_required` / `knowledge_impact`，但会清空旧的结算输入（`updated_knowledge_refs`、`unchanged_reason`），settle 时重新要求；选型元数据仍不可改。Full Plan 修订写入 `governance.amend_log`，brief 写入根级 `amend_log`，并重算 `plan_fingerprint` 与 Markdown 投影。目标或验收语义发生方向性变化时，仍建议 `plan settle --status deprecated --replacement` 另起方案。

### 3.3 生命周期收尾

`plan settle --status implemented` 对 v3 Full Plan 先执行治理终验：`acceptance_required=true` 时至少一个关联 Acceptance 必须以 `passed` 或 `failed` 结项；只有 `deprecated`/`superseded` 的验收集合不足以证明已实施，需要把 Plan 也标记为 deprecated。`knowledge_impact=updated` 时治理输入必须列出存在且 active 的 Knowledge，`unchanged` 时必须提供单行理由。Acceptance 以 failed 结项仍可表达“已实施但验收失败”，但输出 WARN。验证后 Markdown 与索引同步为“已实施-仅追溯”。`--status deprecated` 将同名 JSON/Markdown 移入 `docs/plans/archive/`、移出活索引，并更新明确匹配的 Markdown 链接；`--replacement` 可记录替代方案。

`plan check`（非 `--fast`）对横幅为有效、关键符号已全部在源码命中的方案报 WARN，给出三个出口：已交付走 `--status implemented`，不再推进走 `--status deprecated`，仍在推进的部分交付方案把横幅改为 `状态：有效-部分交付（YYYY-MM-DD 核对）`。核对日起 `PLAN_PARTIAL_DELIVERY_RECHECK_DAYS`（30）天内不再报该 WARN；过期、日期非法或为未来日期时照常报。该横幅仍属"有效"，其余横幅与时效检查不变。

`plan show --plan <path>` 是只读查询：冻结方案返回完整 `content`、`execution_projection`、状态、`acceptance_refs` 与 `governance`；手写方案返回 `markdown` 正文。`plan list` 只读列出活/归档方案、状态、关键符号与关联验收。两者都不写文件，供长任务、上下文压缩后或子 agent 恢复执行上下文。

无伴随 JSON、前 3 行无 Harness 文档标记但有状态横幅的手写方案 Markdown 同样可以 `plan settle`（2.18.0 起）：`implemented` 改写横幅，方案条目位于受管方案区块内时同步改写条目状态；`deprecated` 改写横幅、移入 `docs/plans/archive/` 并改写明确匹配的链接。手写方案没有冻结治理合同，不做治理终验，传 `--governance-input` 以 `invalid_plan_transition` 拒绝。横幅首个 `｜` 之后的附注原样保留。受管区块外的 INDEX 条目属项目正文，不改写，结果以 `handwritten=true` 与 `warnings` 提示手工同步。带 Harness 文档标记却缺冻结 JSON 的方案仍以 `invalid_plan_ref` 拒绝。

### 3.4 ADR

架构 Profile 必须包含 `adr_decision`。主 agent 是唯一写作者；复杂、高风险、跨模块或不可逆决策可以使用只读子智能体复审。已接受 ADR 不原地改写决策，后续通过新 ADR 的 `Supersedes` 保留历史。

## 4. 真实验收合同

`acceptance create` 使用 `docs-harness/acceptance-target-input/v1`，输出固定为 `docs/acceptance/<name>.json`。目标包含标题、2–4 个关键符号、objective 和非空 criteria；可用 `plan_ref` 与 `knowledge_refs` 关联上游受管资产。引用 v3 Plan 时 Harness 自动维护其 `acceptance_refs[]`，模型无需手填；Acceptance superseded 或 deprecated 时移除旧反向引用，此后不再计入该 Plan 的已结项验收。每条 criterion 固定 id、类型、L 层与必要的 evidence_layer，并支持成对填写可选 `pass_criteria`（通过标准）与 `fail_criteria`（失败判定，各 ≥8 字、非空泛且不得相同）。大任务/发版级实机全量验收可声明可选顶层 `live_e2e` 块（`real_dependencies`、`environment`、`isolation_and_cleanup`、`deploy_command` 及可选 `max_fix_rounds` 默认 3、`confirm_before_run` 默认 `true`）：声明后至少须包含 1 条 `local_runtime`/`real_device` 行为标准且每条此类标准必填 `pass_criteria`/`fail_criteria`；渲染出的 Markdown 投影即作为执行前确认清单，默认等用户确认后再跑实机。

`acceptance amend --acceptance <path> --input <JSON> --reason <原因>` 使用与 create 相同的输入形状，仅允许修订 pending 且尚无任何 records 的资产；可以改 title、key_symbols、objective、knowledge_refs 与 criteria，不得改 plan_ref。修订递增 revision、在 revision_history 记录 amend_reason，并同步 Markdown/INDEX。已有记录或已结项时拒绝，需新建 Acceptance 或走 settle。`acceptance show --acceptance <path>` 与 `acceptance list` 提供只读查询；`--dry-run` 对 amend/record/settle 只预检不落盘。

`acceptance record` 继续使用 `docs-harness/acceptance-input/v3`，只登记已经发生的验收，不自动执行测试，也不决定应该跑全量还是聚焦验证。带 `--acceptance` 时必须提供 criterion_id，记录进入 `docs-harness/acceptance-asset/v1` 并更新该标准和总体聚合状态；不带资产时保留 2.0 的独立 Runtime 记录兼容路径，但 payload 明确返回 `persisted_to=runtime`、`linked=false` 和 warning，且带 criterion_id 而不带 `--acceptance` 直接拒绝（`acceptance_link_required`）。独立 Runtime 记录不进入 `docs/acceptance/`，也不计入 Plan 验收。

三种验收类型必须分开：

- `contract_check`：范围、格式和记录一致性；
- `behavior_acceptance`：测试、接口、应用、服务、构建、包或安装的直接行为证据；
- `user_acceptance`：真实硬件、系统权限等 agent 本地确实无法操作、必须经用户确认的最终结果。功能、视觉与交互体验不属于 user_acceptance——agent 必须在模拟器/本地联调中自行走查并优化。

验收层级：

| 层级 | 含义 |
|---|---|
| L1 | 源码、类型、编译或静态合同一致 |
| L2 | 聚焦测试或仓库级全量测试行为成立 |
| L3 | 本地应用或服务真实流程成立 |
| L4 | 构建、包或安装产物成立 |
| L5 | 真实设备行为成立，或权限、硬件等本地无法操作的结果经用户确认 |

Behavior Acceptance 必须声明下列 `evidence_layer`，且只能使用固定 L 层；任一证据层通过都不能替代其他层：

| evidence_layer | 固定层级 | 证明边界 |
|---|---|---|
| `focused_test` | L2 | 受影响模块或目标行为 |
| `repository_full_test` | L2 | 当前仓库全量回归 |
| `local_runtime` | L3 | 本地应用或服务流程 |
| `package_or_install` | L4 | 包、安装器或已安装产物 |
| `real_device` | L5 | 真实设备上的客观行为 |

L1 不能声明行为正确。真实设备 Behavior Acceptance 可以记录 L5 客观行为，但不能替代 User Acceptance；独立记录路径不接受 `user_acceptance + passed`。只有关联 Acceptance、输入含明确 confirmation，且 agent 已收到用户确认原话后显式使用 `--user-confirmed`，才能登记用户验收通过。

通过必须提供实际方法和项目内已存在的常规证据文件；User Acceptance 的明确 confirmation 是独立证据门禁。证据准入：登记入口先逐条校验存在性（缺失报 `acceptance_evidence_missing`），再经 `git check-ignore` 判定，证据落在 git 忽略路径直接拒绝登记（`acceptance_evidence_ignored`），应存放于随仓库提交的路径（如 `docs/acceptance/evidence/<验收名>/`）；若 `evidence_refs` 包含运行态证据包（`docs/runtime-verification/<task>/packet.json` 或 `.docs-harness/runtime/<task>/packet.json`），登记入口与未结项 `acceptance check` 联动执行 `runtime check`，未通过直接拒绝（`acceptance_runtime_packet_invalid`）；声明了 `live_e2e` 的实机标准登记 `passed` 必须附带关联本验收且通过 `runtime check` 的提交态证据包（否则报 `acceptance_live_e2e_packet_required`）。验收证据与失败归因证据共用同一校验函数，非 git 目标不被锁死。失败必须提供总体原因、下一步和非空 `failure_attributions[]`；每项包含 `category`、`summary`、`blocking` 与非空 `evidence_refs`，类别只允许 `change_related|unrelated|pre_existing|environment|flaky`。归因重复、类别未知或证据不存在时拒绝记录。`user_pending` 必须包含已自动验证内容、待用户检查项、最短步骤和 `environment_ready=true`。

结项后的资产再次记录必须显式 `--reaccept`；`acceptance settle --status passed|failed` 必须与逐条标准聚合状态一致，`superseded` 需要 replacement（本仓库另一份活跃 Acceptance）并归档；`deprecated` 用于方案废弃或工作迁出本仓库，可选 replacement 写一行自由文本去向（不解析为本仓库资产，不得含换行与反引号），未完成的 criterion 原样留档，不做聚合一致性要求，同样归档。`acceptance check` 校验指纹、投影、索引、上游引用和通过证据，且只对每个 criterion 的最新一条 record 校验证据存在性与用户确认——被 `--reaccept` 取代的历史记录是纯留痕，不再要求已作废证据永久存在；最新记录违规仍 FAIL。

## 4a. 架构决策（ADR）合同

`adr create` 使用 `docs-harness/adr-input/v1`，输出固定为 `docs/adr/<name>.json`：标题、2–4 个关键符号、context、decision、consequences 与可选 `supersedes`（每项必须是已存在的 ADR 资产）。定稿后不得手改 JSON/Markdown；活跃 ADR 内容修正用 `adr amend --input`（同 create 形状）并必填 `--reason`，递增 `revision`、追加 `revision_history`，不得改变 `supersedes`。失效时 `adr settle --status deprecated|superseded` 归档并退出活索引，superseded 必须提供活跃 ADR 作为 replacement。`adr check` 校验指纹、投影、索引与 supersedes 引用有效性。

## 4b. 运行态验证证据包合同

产生运行态行为（页面、接口、应用、命令或安装流程）的任务，先用 `python3 scripts/harness.py runtime init --target <项目> --task <task> --surface <web_ui|desktop_ui|mobile_ui|api|cli|install|other> --risk <simple|complex> [--style <ios_hig|android_material|mobile_adaptive|desktop_native|web_app|cover_editorial|illustration_asset>] [--mock] [--acceptance-ref <path>] [--force]` 按 schema 常量派生证据包骨架与 `evidence/` 目录（UI/封面任务推荐在**动工前**先运行 `runtime init`，自动探测项目既有设计 Token 并生成 `.docs-harness/inputs/<task>-frontend-design-brief.md` 前置设计简报；视觉素材风格同步锁定 AI 生图提示词 6 条编译铁律并配置高清+400px 缩略/暗底双图预设），成图/截图后可先运行 `python3 scripts/harness.py runtime inspect --target <项目> --image <图1> [--image <图2> ...] [--expected-size WxH ...] [--check-bleed] --json` 在 0.3 秒内完成本地确定性像素体检（零外部 API 依赖，拦截白/黑单色废图、尺寸错配、重复截图、边缘漏底与封面出血爆框并输出可直接贴入盲审任务书的 `summary_lines`），补齐真实观察与证据后再用 `runtime check --target <项目> --packet <路径> --json` 校验；退出码 0 表示通过，2 表示证据包不合法。检查器只读取项目内证据包和证据文件，不启动应用、不截图、不访问网络。

证据包 schema 为 `docs-harness/runtime-verification/v1`。路径按风险固定：A/B 级复杂交付、页面/核心交互改版或带 `acceptance_ref` 的 UI 证据包放 `docs/runtime-verification/<task>/packet.json` 并随仓库提交，`risk` 必须为 `complex`；非 UI 小改动与 C 级局部 UI 微调（单组件/单弹窗样式、对齐、文案或状态行调整，无 `acceptance_ref`）放 `.docs-harness/runtime/<task>/packet.json`，`risk` 必须为 `simple` 且目录由 `project init/upgrade` 生成的嵌套 `.gitignore` 忽略。`task` 必须等于证据包目录名；证据文件放在同目录 `evidence/` 下，提交路径中的证据不得被 git 忽略。

包内必须包含：可复现的 `environment`（启动命令、数据准备；使用 mock 时声明原因和不能证明的限制）、至少一条真实 `flows`、覆盖成功/空/错误/加载或禁用等状态的 `states`、覆盖真实/空/非法/边界（UI 另加长或特殊）的 `data`、至少一次对抗性 `probes`、`iterations`、`uncovered` 和 `conclusion`。UI 运行面包括 `web_ui`、`desktop_ui` 与 `mobile_ui`：`risk=complex` 的 UI 任务必须提供至少两个不同尺寸视口的截图（满足 ≥2 不同尺寸前提下，可用可选 `theme: "light"|"dark"` 按 `(size, theme)` 拆分同尺寸明暗主题；仅单尺寸拆分明暗主题仍拒绝）与视觉、交互、文案、可访问性四组观察及双桶对抗探测；`risk=simple` 的本地 C 级局部 UI 微调（无 `acceptance_ref`）放宽为至少 1 个视口截图、1 条流程、1 次探测、`success`/`error` 状态、`realistic`/`empty` 数据与 `visual_checks`/`copy_checks` 两组观察。不同视口不能复用同一张截图。UI 前置设计简报与视觉审查：所有 UI 任务运行 `runtime init` 时，按 `--style`（或按运行面与 `ios/`/`android/` 目录自动推断为 `ios_hig`、`android_material`、`mobile_adaptive`、`desktop_native`、`web_app`；海报封面传 `--style cover_editorial`、产品插图/空状态配图传 `--style illustration_asset`）及有界探测到的项目既有设计 Token 文件，在 `.docs-harness/inputs/<task>-frontend-design-brief.md` 生成实现前置规范供主智能体在画原型和写代码前遵循；复杂 UI/视觉任务同步在 `.docs-harness/inputs/<task>-visual-director-prompt.md`（非视觉素材 UI 任务另生成 `.docs-harness/inputs/<task>-prototype-review-prompt.md`）生成同源「产品视觉总监」盲审任务书（主智能体先跑 `runtime inspect` 填入本地 0.3 秒图片体检摘要，并仅填 1–2 句纯业务目标，严禁夹带代码实现解释或诱导放行语），委派轻量快速档独立只读子智能体（如 Antigravity 默认 `Model="flash"`，严禁临场编写/运行像素测量脚本；二审复用同一会话增量复核）实际读取 `evidence/` 下至少两个不同视口/形态截图并只读抽查项目设计 Token 真源，依次输出逐图画面复述（`screenshot_observations`，>=16 字且不同视口禁重复）、分端风格与项目 Token 一致性结论（`style_profile`、`token_compliance`，>=16 字且禁照抄维度观察）、同源六维红线核查（`dimension_checks`，界面与视觉素材复用同一组 6 键但按风格切换专属尺子，每维 >=12 字且禁跨维度复制）以及 `P0`/`P1`/`P2` 分级意见与 `approved`/`changes_requested` 裁决（纯 `P2` 放大镜微瑕放行不打回，修复重截最多 2–3 轮，纯主观审美分歧交用户拍板），结果记入 `ui.visual_review`；关联 `acceptance_ref` 的 UI 证据包强制必填 `ui.visual_review`，存量无关联历史 UI 包以及 Git `HEAD` 中已提交且未触碰的旧版 4 字段 `ui.visual_review` 证据包保持兼容；新增页面、核心弹窗或布局/交互大改还须在进入正式编码前输出可点击单文件 HTML 原型（内置多状态切换与双视口预览，复杂产研评审按需采用顶部状态切换 + 主交互舞台 + 右侧状态/契约透视的三段式结构，正式开发禁复制原型内联样式），按宿主能力分流展示：有原生全幅/侧栏预览面板（如 Artifact、IDE HTML 预览）优先走全幅面板呈现（可配评审文档，禁挤入窄聊天流且无需另起服务），无全幅面板则给路径与状态摘要供浏览器直开（不私自起常驻服务），两种情况均同步留档至 `.docs-harness/views/<task>-prototype.html`；**原型交付用户确认前，须先在后台无头渲染截取双视口与关键状态图（`.docs-harness/views/<task>-prototype-shots/`），运行 `runtime inspect` 体检并按 `-prototype-review-prompt.md` 委派轻量档「产品视觉总监」盲审修清 P0/P1 至 `approved`**，然后再呈交用户确认，并在 `frontend_ui` 方案的 `interactive_prototype` 字段记录自审与确认结论（局部文案或小样式修正可豁免）。非 UI 任务用 `ui.applicable=false` 和原因明确排除。可选字段 `acceptance_ref`（活跃 `docs/acceptance/<name>.json`，并校验其 SHA-256 指纹防篡改）、`flows[].criterion_id`、`iterations[].deploy_ref` 与 `iterations[].rechecked_criteria` 用于打通大任务实机闭环：当关联的 Acceptance 含 `live_e2e` 块时，`runtime check` 额外硬拒 `environment.mock=true`、非提交态/非 `complex` 路径、漏测任一冻结实机 `criterion_id`、轮次缺少 `deploy_ref`，以及有缺陷修复却未在终轮更换 `deploy_ref` 或缺少 `rechecked_criteria`；失败轮次超过 `max_fix_rounds` 时报 WARN 提示核对熔断与防补丁堆积。

检查器拒绝以下空转证据：`expected` 与 `observed` 照抄、`observed` 只有“正常/通过/符合预期”等空泛词、任何字段仍保留 `runtime init` 生成的原始骨架占位符（`runtime_packet_placeholder_unfilled`，不影响含合法 HTML/泛型的真实观察）、证据文件不存在或过小、必需状态缺失、complex UI 只有单视口（含仅同尺寸分主题）或重复截图、真实图片呈现白/黑/全透明废图（`runtime_ui_image_blank`）或解码损坏（`runtime_ui_image_corrupt`）或视口尺寸/方向严重错配（`runtime_ui_viewport_size_mismatch`，自动兼容同宽纵向全页长截图与单视口附图，且 Git `HEAD` 中已提交且未改动的存量 UI 证据包降级为 WARN 保持零迁移兼容）、`ui.visual_review` 缺失（关联 `acceptance_ref` 时）/未通过/未覆盖双视口真图/缺逐图复述或六维观察/复制同句评语/未替换 `<...>` 骨架占位符/空泛评语、没有对抗性探测、有缺陷却没有“首次失败 → 修复 → 复验通过”的迭代、mock 未写限制、未注册字段、路径或 `task` 不符合约定，以及上述 `live_e2e` 违规项。`runtime inspect` 拒绝含 `..` 或符号链接逃出项目目录的相对 `--image` 路径（显式绝对路径可用于检查外部 Artifact 产物）以及非法或多余的 `--expected-size`。检查通过只证明证据结构和覆盖矩阵成立，不证明截图与实际页面一致，也不替代真实用户验收；视觉与交互仍由 agent 与产品视觉总监子智能体走查，真实硬件/权限才交用户。

## 4c. 验证默认后台

验证默认让用户无感：用户只需要最终结果，不需要配合或围观。「打扰」指出现可见窗口、焦点切换、全屏或置顶遮罩、任务栏闪烁、终端窗口、声音，或自动打开资源管理器、图片查看器、文件夹。

| 验证层 | 默认做法 | 可否后台 |
|---|---|---|
| 单测、构建、静态检查、接口 | 后台进程执行，输出重定向到日志，只读摘要 | 是 |
| Web / Electron UI | 隐藏窗口（`show:false`、`focusable:false`、`skipTaskbar:true`），用 `webContents.capturePage()` 或离屏渲染截图 | 是 |
| Windows 原生 / WPF | `RenderTargetBitmap` 或离屏窗口渲染，不把验证窗口放到桌面 | 是 |
| 模拟器 / 设备模拟 | headless 或后台启动，断言与截图走 CLI | 是 |
| 外部浏览器 | 独立 profile、独立窗口或离屏，不碰用户当前标签页 | 通常是 |
| 真实硬件、系统权限、原生弹窗 | 无法后台，按前台例外协议集中一次 | 否 |

分层细则：

- 单测与构建不重复跑；输入未变不重跑，长任务放后台，完成后读日志，不用前台终端持续刷输出。
- Electron 隐藏窗口不要用 CDP `Page.captureScreenshot` 截图，该调用可能永久挂起；统一走 `webContents.capturePage()`，离屏截图入口收口到项目统一脚本，不在用例里各写一套。
- WPF 卡片用离屏渲染；禁止全屏置顶背景，禁止把验证卡片显示在用户桌面。
- Windows 隔离桌面终端避坑：若宿主内置终端运行于隔离桌面层（如 Antigravity 的 `run_command`），凡需用户肉眼联调的可见桌面窗口、Electron 或系统托盘程序，禁止在隔离终端直起（进程会占端口但主桌面不可见）；已装真实桌面启动器（如 `agent-desktop` MCP `desktop_launch`，注意对已有 `node`/`cmd`/`powershell` 映像改用 `--detach` 脱钩与防超时参数）时经真实桌面拉起，否则确认端口空闲后将最短启动命令交用户自行执行；Windows 端口探测统一用 `netstat -ano`，不用慢速 `Get-NetTCPConnection`。
- Android 模拟器用 `-no-window` 启动，截图走 `adb exec-out screencap -p`；iOS 模拟器用 `simctl boot` + `simctl io booted screenshot`，不打开 `Simulator.app`；项目内 mock 或设备模拟器用后台进程、CLI 断言和日志。
- 只有图形保真度或真实输入必须肉眼确认时，才显示模拟器窗口，并按前台例外协议处理。
- 证据截图和日志直接写入验收或证据目录，不自动打开文件夹或图片查看器。

前台例外协议仅限真实首帧合成、窗口层级或焦点（NoActivate）、多 DPI、原生弹窗、真实硬件五类场景：

1. 先确认后台方案确实不可行，再申请前台。
2. 上前台前用一条消息说明会出现什么窗口、持续多久、为什么必须前台。
3. 窗口保持最小，不抢焦点，不用全屏顶置，不覆盖用户当前工作。
4. 结束后关闭全部验证窗口，恢复用户原前台窗口。
5. 用户正在工作时延后，攒到最后一次集中验证，不中途打断。
6. 未提前说明的前台验证视为未完成；收尾记录必须写明前台/后台、显示了什么、持续多久。

批处理与判定：

- 同一批次只跑一次验证；能合并的检查合并成一个后台脚本，避免反复弹窗或反复刷日志。
- 验证完成的标准：全程后台，或已按前台例外协议执行；二者都不满足则不算完成。
- 失败先在后台读日志定位；确需交互式调试才申请前台，并说明原因和预计时长。

## 5. 统一资产检查合同

`assets-check` 聚合 Plan、Knowledge、Acceptance、ADR 领域检查、ScriptHygiene 脚本卫生扫描及跨资产正反向关系（`checked` 字段含 `plans`/`knowledge`/`acceptance`/`adr`/`script_hygiene`/`cross` 六个键；`cross` 在 `--fast` 下增量校验本次改动或带 `acceptance_ref` 的 `docs/runtime-verification/*/packet.json`，全量模式下巡检全部提交态证据包，未改动的存量无关联坏包报 `runtime.verification` WARN），并检查完整 `AGENTS.md` 的 UTF-8 字节数与受管/自定义分账（即使在 `--fast` 下也运行；超过 `AGENTS_FILE_MAX_BYTES`=24,000 字节报 `entry.budget` WARN 并列出受管块/项目自定义字节及外置 `docs/agent-runbook.md` 建议，防止在 Antigravity 等宿主中被尾部截断；受管入口真源 `scripts/agent_prompt.md` 渲染后预算为 `≤ MANAGED_PROMPT_MAX_BYTES`=18,000 字节；`project check` / `project upgrade` 复用同一分账检查，超过 `AGENTS_FILE_WARN_BYTES`=22,000 字节即出 `agents_budget_near_limit` 黄灯、超过 24,000 字节出 `agents_budget_exceeded` 黄灯）。结构、Schema、指纹、索引、活引用、改动或关联 Acceptance 的提交态运行态证据包和已结算合同破坏属于 FAIL；声明矛盾、pending 验收指向归档 Plan、长期未结项、`AGENTS.md` 超 24,000 字节、存量无关联运行态坏包与 `live_e2e` 失败轮次超 `max_fix_rounds` 等属于 WARN。默认只有 FAIL 返回非零，`--strict` 使 WARN 也失败；`--fast` 跳过 Plan 符号存活、Git 历史时效与未改动无关联运行态包慢检查，供 pre-commit 使用。WARN 按 Plan 索引/陈旧/结算、Structure CODEMAP/体量、ADR/Knowledge/Acceptance 投影、`runtime.verification` 与 `entry.budget` 等分组，`warning_summary` 返回总数、可行动/提示数与重复数；非 JSON 输出默认只显示可行动优先的 5 条预览，`--verbose` 输出全部，`warnings` 在 JSON 中始终完整。

ScriptHygiene 对 tracked 脚本（`*.sh`/`*.iss`/`*.bat`/`*.cmd`/`*.ps1`）做全仓字节级扫描：同一文件混入 CRLF 与裸 LF 即 FAIL 并指明两种行尾各自行数；目标非 git 仓库或 git 不可用时跳过（`checked=0`，不产 WARN，避免 `--strict` 对环境性跳过误报——pre-commit/CI 永远在 git 仓库内运行）。它不是生命周期资产，没有 create/update/settle 动作。

Structure checker 对下游项目排除 harness 自带文件：`scripts/harness.py`、全部受管模块与 `scripts/githooks/` 由安装器写入，其体量与 CODEMAP 登记都不归下游处置（2.16.0 升级 10 个下游时 WARN 几乎全是这些文件）。排除集由 `harness.py` 的 `structure_exempt_paths()` 单点构造后经 `exempt` 参数传入 `check_structure` / `structure_report`，在枚举之后、判定之前整体剔除；受管模块不反向持有安装清单。`_codemap_consistency_warnings` 不受 exempt 影响——那校验的是项目自己登记的条目是否失活。

源包自身不排除，否则会丢掉"新增受管模块未登记 CODEMAP"这道守卫。源包判定为 `is_source_package()`：当且仅当 `SKILL.md` 的 frontmatter `version` 与 `evals/evals.json` 的 `version` 同时存在。它只读这两个标记文件，不读 `package.json` 与 `plan-templates/`（任意 npm 下游都可能有 `package.json`/`VERSION`，判别式过弱；模板本就是被安装的），也因此不把 `read_json` 的崩溃面带进结构检查。三种不可读形态一律判为"不是源包"而非报错：`evals/evals.json` 非法 JSON（`HarnessError`）、`SKILL.md` 非 UTF-8（`UnicodeDecodeError`）、两者的权限或 IO 故障（`OSError`）。

`structure check --base <ref>` 可把增量对比基线从默认 HEAD 换成任务起始 commit；函数级旧版本也按该基线读取，适合共享 worktree 中区分本次改动与用户既有改动。符号存活判定先去掉注释，再用词边界 token 匹配：字段、枚举成员、类型标注赋值、环境变量、字符串常量和带点引用都算存活；路径等非标识符才退回子串。Plan check 一次分词批量判断全部方案符号，避免逐符号重复正则；demo-desktop 的完整 plan check 从约 130 秒降到约 5 秒。

Plan check 额外校验 INDEX 条目的标题、关键符号、状态与 Markdown 横幅/冻结 JSON 是否一致；Knowledge、Acceptance、ADR 的 check 校验 Markdown 横幅与 INDEX 状态是否与 JSON 一致。投影漂移目前以 WARN 报告，`--strict` 下阻断。 Plan check 的 Markdown 扫描与 knowledge query 的文档候选优先使用 `git ls-files`（含未跟踪但未忽略文件），非 git 项目回退目录遍历；归档死链检查一次预读 Markdown，避免 archived × markdown 的重复 IO。

零资产但四类安装结构完整的项目检查通过。命令不得从 Git diff、提交信息或任务文本推断必须创建资产。

`report init --task <任务名> [--packet <证据包>] [--force]` 预填带 `<!-- docs-harness:report-skeleton/v2 -->` 标记的 `.docs-harness/reports/<YYYY-MM-DD>-<任务名>.md` 收尾骨架（自动读取 `git status --short -uall` 改动路径与可选运行态证据包摘要/视觉审查结论/未覆盖项，附测试接缝与产品伴生面联动自查项，默认拒绝覆盖）；未替换受管骨架占位符或留空章节的报告会被 `report check` 拒绝（含追加写入时聚焦校验最新一段）。`report check --path <报告>` 保持五项基础字段统计口径（改动路径、验证命令、退出结果、验证层级、未覆盖项，兼容 `usage report` 与历史手写报告）；通过返回 `status=passed`，缺项返回 1 与 `missing` 标签，文件不存在返回 `report_missing`（退出码 2）。`report closeout --path <报告> [--packet <证据包>] [--strict]` 在单次调用中串联执行 `report check`、可选 `runtime check`、`assets-check`（默认 `--fast`，传 `--strict` 切严格）与 `git status` 快照并返回聚合结果（同时在 `checks.assets` 中按本次改动路径、报告/证据包与任务名直接过滤返回 `related_warnings` 与 `warnings_preview`），把常规 3–4 轮收尾检查压为 1 轮并免去二次过滤警告。

`checklist check --path <清单>` 按双模式校验 `.docs-harness/tasks/<任务>.md`：含 `docs/plans/*.json|md` 引用的清单进入 `plan_linked` 模式，仅校验 `plan_ref` 与 `- [ ]` 进度勾选项（不复述方案）；无 Plan 引用的清单进入 `standalone` 模式，校验改动文件与符号、禁碰边界与脏文件、已知陷阱、验收命令与层级及 `- [ ]` 进度勾选项。缺项返回 1 与 `missing`，文件不存在返回 `checklist_missing`（退出码 2）。

## 6. 风险、授权与数据边界

Docs Harness 不提供任务级 Gate、动作 preflight、授权文件或 Host Adapter。Git 写入、删除、发布、安装和外部系统写入使用 agent 原生授权与沙箱。

不建立任务级 usage 采集或遥测；harness 自身命令面的本地调用日志见 [§9](#9-本地使用观测合同)（可关、不外发、不改变任何命令的行为与退出码）。

Harness 不采集用户授权、不解析 agent usage、不保存原始用户聊天或模型推理。需要评估产品效果时，另行进行明确的只读抽样审查，不能让每个业务任务承担遥测成本。

## 7. 安装合同

项目安装只提供：

- 受管的 direct-first `AGENTS.md` 区块（fresh init 在顶部预置「项目自定义红线 ≤4 KB + 外置 `docs/agent-runbook.md`」注释骨架，不覆盖已有项目正文），以及只含一行 `@AGENTS.md` 导入的 `CLAUDE.md` 区块（2.25.0 起；规约正文只在 `AGENTS.md`）；
- `scripts/harness.py` 与受管资产生命周期模块（`managed_assets`、`asset_checks`、`plan_governance`、`knowledge_assets`、`acceptance_assets`、`adr_assets`、`script_hygiene`、`structure_check`、`structure_ts_functions.cjs`、`usage_log`、`usage_report`、`report_check`、`checklist_check`、`runtime_check`、`runtime_init`、`runtime_packet`、`design_style_brief`、`image_probe`、`visual_review`、`symbol_check`、`acceptance_diagnostics`、`diagram_view`、`plan_amend`、`plan_selection`、`plan_check`、`acceptance_amend`、`acceptance_render`、`asset_query`、`cli_support`、`host_hooks`、`host_plugin_audit`、`host_plugins`、`host_rules`、`plan_root_cause_hook`、`context_budget_hook`、`agent_prompt.md`）；
- 版本化 `plan-templates/`；
- `scripts/githooks/`。目标是 git 仓库且 `core.filemode=false`（Windows 默认）时，`init`/`upgrade --apply` 会把索引中缺失或非 `100755` 的两个钩子以 `git update-index --add --chmod=+x` 登记，内容随之进入暂存区，payload 的 `githook_index_mode_registered` 列出登记路径；登记失败以 `githook_index_mode_failed` 报错并给出手工命令，被 git 忽略的钩子路径不强行加入（2.23.0）；
- 用户级宿主防治标 Stop Hook、宿主受管规则与 Antigravity 配套插件安全门禁（`scripts/host_hooks.py`、`scripts/host_rules.py`、`scripts/host_plugin_audit.py`、`scripts/host_plugins.py` 与 `scripts/plan_root_cause_hook.py`）：`project init/upgrade` 在预览与 `--apply` 时均探测当前机器是否已配置用户级防治标 Stop Hook（支持 `antigravity`、`claude-code`、`codex`、`qoder`、`zcode`、`deepseek-harness` 六个宿主，并接受 `--host <id|skip>` 显式指定）。默认和 `--host skip` 均不写用户配置、不刷新已配宿主、不拉取插件。显式选择 Codex 时先校验现有配置。Python 3.9/3.10 只处理简单表、单项表数组和单行字符串、整数、布尔值，Python 3.11+ 使用内置 tomllib。无法安全处理时返回 `host_preflight_failed`，不改项目、宿主或项目用量日志。显式选择宿主并应用后，脚本落盘到 `~/.docs-harness/hooks/plan_root_cause_hook.py`（Antigravity 同时落盘轻量 `PreInvocation` 上下文水位提醒脚本 `~/.docs-harness/hooks/context_budget_hook.py`，仅在主会话每轮首呼读取日志末尾实测 Token，跨 `200k`/`350k` 时以零模型 Token 的界面横幅提醒 `/compact`，尊重用户 `enabled: false`），各宿主配置按既有格式幂等合并，不破坏原有设置；对 `antigravity` 宿主同时幂等写入 `~/.gemini/config/rules/docs-harness-antigravity-subagents.md`、`docs-harness-output-rules.md`（升级按标记清理旧 `docs-harness-plain-language.md`）、`docs-harness-workflow.md` 及仅 Windows 的 `docs-harness-windows-gui-launch.md`：仅当磁盘内容与已知历史受管模板归一化指纹精确匹配时自动升级，经用户微调的同名文件或自定义规则保留并提示；方案补查 pending 凭证绑定事件类型与目标方案身份，防止跨方案误签。工作流按可用工具路由，无插件时用原生工具。宿主操作不安装或刷新插件。仅显式选择旧插件命令时对 `agy-fast` 执行**零前置执行强安全审查门禁**：未安装时仅以纯静态方式暂存候选包（`git clone --depth 1` 禁用 hooks/symlinks 或 GitHub 官方 tarball 白名单校验，绝不先执行远端 `npx`/`install.mjs`），经 `audit_agy_fast_candidate` 全量静态审查（清单/符号链接/禁入二进制/`mcp_config.json` 与 `hooks.json` 白名单/JS 导入、动态执行、混淆、外链域名、凭据访问/Trojan Source 隐藏字符/`rules/AGENTS.md` 提示词注入）通过后才由 Python 原子复制受审文件；任一阻断项命中即 `status=blocked`、不改插件。`plugin audit` 与不带 `--apply` 的 `plugin upgrade` 无论成功或拒绝均不写报告、宿主缓存及项目用量日志，审查结果随响应返回，`audit_report_path` 为 null。仅 `plugin upgrade --apply` 完成审查时（含拒绝）将报告写入 `~/.gemini/cache/agy-fast/security-audit-last.json`；显式插件安装/升级强制将 `~/.gemini/cache/agy-fast/config.json` 的 `autoUpdate` 锁定为 `notify`（保留 `off`），彻底关闭后台静默自动更新，并幂等同步受管 `~/.gemini/config/plugins/agy-fast/rules/AGENTS.local.md`（不覆盖用户自定义版）；后续升级统一走 `python3 scripts/harness.py plugin audit`（只审不写并输出版本/文件/行级差异）与 `plugin upgrade --apply`（审查未通过退出码 1 且不改现有版本）。离线或缺少 Node.js ≥ 20 时降级告警不阻断主体安装，`DOCS_HARNESS_SKIP_HOST_PLUGINS=1`、旧插件禁用、agent-fast 目录存在或配置启用、插件配置异常均阻止旧插件安装与刷新。升级不自动启用插件。宿主配置，不占项目 `AGENTS.md` 18 KB 预算，不触碰其他宿主。
- `docs/plans/`、`docs/knowledge/`、`docs/acceptance/`、`docs/adr/`、各自 archive 与 `docs/INDEX.md` 独立索引区块；
- 缺失时的项目级 `CHANGELOG.md`、`TODO.md`、`README.md` 骨架（已存在绝不覆盖）；
- `.docs-harness/config.json`（`docs-harness/project-config/v13`，含 `usage_log.enabled`）；
- `.docs-harness/inputs/`：一次性输入 JSON（`plan create --content`、`plan settle --governance-input`、`knowledge`/`acceptance`/`adr` 各自的 `--input`）的约定位置，init 与 upgrade 都确保其存在并落一个内容为 `*` 的嵌套 `.gitignore`（已存在则一律不覆盖）。它既在项目内满足输入文件必须位于项目内的要求，又不入库，且不在 `LEGACY_RUNTIME_NAMES` 内、升级不清理；1.x 运行态目录 `.docs-harness/task-inputs/` 仍按 legacy 清除，两者不做迁移。
- `.docs-harness/tasks/`（2.19.0 起；2.36.0 补双模式契约）：任务进度与跨会话交接清单的约定位置，与 `inputs/` 同一套判定（`LOCAL_ONLY_DIRS`）：init 与 upgrade 确保存在并落内容为 `*` 的嵌套 `.gitignore`（已存在不覆盖），不入库、升级不清理。有 Plan 的任务清单只引用 Plan 路径并记进度，不写回冻结合同；无 Plan 清单须包含改动文件与符号、禁碰边界与脏文件、已知陷阱、验收命令与层级四要素与进度条目，可用 `checklist check` 自检。
- `.docs-harness/views/`：`view <source> [--open] [--target .] [--json]` 把一个 Mermaid 源码文件渲染成 `<源文件名去扩展名>.html` 写到这里（页面从 CDN 加载 mermaid），与 `inputs/` 同一套判定（`LOCAL_ONLY_DIRS`），不入库、升级不清理。错误码：`view_source_missing`、`view_source_empty`、`view_source_not_utf8`；`--open` 打开失败为 `view_open_failed`，页面已写入，payload 带 `path`。

`project init`、`upgrade`、`uninstall` 不带 `--apply` 时只返回 `mode: preview` 与 `write_performed: false`，不落任何文件（`init` 自 2.22.0 起）。fresh init 初始化四类空资产目录、受管索引区块与缺失的项目级文档骨架，但不生成项目事实、验收结论、规则目录或任务 Runtime，不自动启动知识、ADR、Changelog、TODO 或后台治理 Job。upgrade 先补齐四类体系，再清理指纹归属明确的旧规则、已识别知识地图、旧版本受管区块和旧 Runtime；四类用户资产、项目文档、质量账本、已修改或归属不明文件保留。`release sync --strict` 要求 CHANGELOG 顶部版本与 VERSION 一致；`project check` 对缺失的 CHANGELOG/TODO 出 red、TODO 条目格式问题出 yellow。

2.4.1 曾发布错误的方案模板配置指纹。upgrade 只把与 2.4.1 官方发布文件逐字匹配的已知指纹作为兼容归属；内容有任何额外修改仍拒绝覆盖。成功升级后统一写回当前真实文件指纹，不长期保留双重归属状态。指纹偏离类 `install_conflict` 一次性列出全部偏离文件（不再先撞先报），message 附三条出路（恢复安装版本后重试升级／确需保留的修改合入 docs-harness 随新版本升级／保持分叉则跳过升级），`extra_payload.install_conflicts` 携带结构化清单（path/reason/actual_fingerprint/allowed_fingerprints）供 agent 消费；symlink、非常规文件、安装指纹无效等结构性错误保持即时抛，`code` 与退出码不变。

## 8. 迁移与移除边界

`run|context|progress|verify|task|background|authorization`、`--legacy-opt-in` 和知识维护 Job 已从 2.x CLI 与控制器删除。2.x 不读取、创建、继续或验证 1.x 任务状态；旧项目只通过 `project upgrade` 执行单向迁移。

旧规则目录和 1.x 状态机测试不进入源码当前产品面或 npm 包。`docs/history/` 只在仓库中保留历史证据，不进入默认知识检索和安装包。完整清理、保留和失败关闭规则见 [2.0.0 迁移指南](migrations/v2.0.0.md)。

## 9. 本地使用观测合同

只覆盖 harness 自身命令面，供维护者判断哪些能力值得保留、简化或移除。不遥测、不外发、不做门禁。

### 9.1 事件 schema

`docs-harness/usage-event/v1`，落盘 `.docs-harness/usage/YYYY-MM.jsonl`，按月分文件、append-only、一行一事件。v1 只有一种事件 `cmd.invoke`，在 `harness.py` 的 `main()` 单点记录。

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | str | 固定 `docs-harness/usage-event/v1` |
| `ts` | str | UTC ISO8601，事件写入时刻 |
| `event` | str | 固定 `cmd.invoke` |
| `command` | str | 一级子命令 |
| `action` | str | 二级动作；`assets-check`、`self-test` 无 action 时不写该键 |
| `exit_code` | int | 命令退出码 |
| `duration_ms` | int | 命令耗时 |
| `result` | str | 取 `payload["status"]`，仅当其为字符串时写入（`created`/`frozen`/`pending`/`passed`/`failed`/`error`/`dry_run_valid`/`needs_delivery` 等既有枚举） |
| `error_code` | str | 仅 `result=error`（`HarnessError` 路径）时取 `payload["code"]`，为标识符枚举（如 `invalid_plan_ref`）；不记错误 message。2.18.0 新增的可选键，schema 版本不变 |
| `flags` | dict | 枚举白名单六项：`status`、`reaccept`、`dry_run`、`strict`、`fast`、`user_confirmed`；取值为假或 None 的键不写入 |
| `hits` | int | `len(payload["facts"])`，仅 `knowledge query` |
| `failures` | int | `len(payload["failures"])` |
| `warnings` | int | `len(payload["warnings"])` |

推导不出的字段直接不写键，不写 `null`；读侧统一 `.get()`。参数解析失败（argparse 直接 `SystemExit`）与非 `HarnessError` 的未捕获异常不产生事件。

### 9.2 不入库

`usage_log` 首次写入时在 `.docs-harness/usage/` 内落一个内容为 `*` 的 `.gitignore`。自包含、不触碰项目根 `.gitignore`、不改安装器。

### 9.3 开关

config v13 新增 `usage_log.enabled`，默认 `true`（唯一真源 `usage_log.USAGE_LOG_DEFAULT_ENABLED`）。`is_enabled` 当且仅当 `config["usage_log"]["enabled"] is True` 返回 True：config 缺失、非 JSON、非对象、键缺失、值非 True 一律不记录——没安装就没有观测面。`project upgrade` 沿用用户已显式关闭的取值；`project check` 以 `usage_log_invalid` 校验该键必须恰为 `{"enabled": bool}`。

v12 及更早 → v13 的那一次升级会在 `project upgrade` 的预览与 `--apply` 两条 payload 里带一条 `notices`，一次性告知日志位置、不入库不外发、以及关闭方法。条件是升级前的 config 缺 `usage_log` 键且新值为开——因此 fresh `init` 不提示（`existing` 为 `None`），已是 v13 的项目再升级也不重复提示。

### 9.4 `usage report` 命令

`python3 scripts/harness.py usage report [--target .] [--days 30] [--json]`。`--days` 必须是正整数，默认 30。

输出键：`window_days`、`event_count`、`commands`（A 采纳度：`exit_codes` 按退出码取值分桶、不贴成败标签；`errors` 只数 `result=error`，`error_codes` 为其错误码分布；`real_failures` 只数退出码 1/2，`warning_runs`/`warning_metrics` 给出每次命令的 WARN 率）、`adherence`（真实失败率、检查 WARN 率）、`report_completeness`（窗口内收尾报告的五项字段完整率与逐项计数）、`asset_lifecycle`（B，成功＝退出码 0 且非 dry-run）、`acceptance_rework`（C，分母取退出码 0 与 3）、`plan_settlement`（D）、`knowledge_query`（E）、`checks`（F：每个检查命令的 `calls`、`clean` 与最近一次调用的 `last_failures`/`last_warnings`；2.18.0 起不再跨调用加总，未处置的同一条告警每次提交都会重复计入）、`summary`、`limitations`。

输出契约沿用 `structure report`：返回 dict 交由既有 `emit()` 呈现，非 json 模式按 `key: value` 逐行输出，`--json` 输出整体 JSON；本命令不带独立文本渲染器。报告内容永不触发非零退出；`--days` 非法与日志不可读走 `HarnessError`（退出码 2）。

`acceptance record` 退出码 3 表示记录已存入但整体验收未通过（`0 if result["status"] == "passed" else 3`），因此计入 C 组分母；退出码 3 在 `project upgrade`、`plan settle` 里语义各不相同，故 A 组只分桶不解释。

### 9.5 边界

- 不外发：无网络、无遥测、无自动提交；跨仓库汇总由维护者自行运行 `usage report --json` 后手工合并。
- 不做门禁：任何命令不因日志内容或日志写入失败改变行为与退出码。
- 只覆盖 harness 命令面：不监控默认直跑的普通任务。
- 不记自由文本：不记 query 原文、路径、资产名，只记枚举值与计数。
- 写入失败静默降级：`append_event` 返回 False，豁免范围只限 `OSError` 与 `UnicodeEncodeError`；`read_events` 在真实命令读路径上不豁免，只跳过无法解析的行（Windows 非原子追加下的撕裂行）。
