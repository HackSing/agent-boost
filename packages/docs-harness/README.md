<div align="center">

# Agent Boost — Docs Harness

**面向 AI Agent 的系统化根因排查与轻量项目文档治理工具**

默认直接完成任务；仅在确有长期价值时，管理 Plan、Knowledge、Acceptance、ADR 四类项目资产的完整生命周期。

> 隶属 **[Agent Boost](https://github.com/HackSing/agent-boost)**（整合 `agent-fast` 多宿主加速与 `docs-harness` 工程治理）。为保持向后兼容，内部包名与 CLI 入口（`docs-harness`、`scripts/harness.py`）维持原有命名不变。

[![Version](https://img.shields.io/badge/version-2.46.5-2563eb.svg)](CHANGELOG.md)
[![Assets Check](https://github.com/HackSing/docs-harness/actions/workflows/assets-check.yml/badge.svg)](https://github.com/HackSing/docs-harness/actions/workflows/assets-check.yml)
[![Python](https://img.shields.io/badge/python-3.9%2B-3776ab.svg)](https://www.python.org/)
[![Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-16a34a.svg)](scripts/harness.py)

[快速开始](#快速开始) · [工作方式](#工作方式) · [命令参考](#命令参考) · [设计文档](docs/README.md) · [更新日志](CHANGELOG.md)

</div>

---

## 为什么需要 Docs Harness

AI Agent 可以直接读取代码、修改文件和运行测试，但复杂项目中的方案、事实和验收结果经常散落在对话里，难以长期发现、更新和审查。

Docs Harness 将这些内容沉淀为项目内、可版本管理的资产，同时避免把所有任务都变成重型流程：

- 普通问答、只读检查、局部修改、构建和测试默认直接执行，Harness 调用数可以为 0；
- 复杂、跨模块、高风险任务按需创建方案和验收资产；
- 只有具备当前源码或项目文档证据的可复用事实才进入 Knowledge；
- 已有资产受到 Schema、指纹、引用、状态、索引和归档检查；
- 不建立第二套任务审批、授权或运行状态机。

> 核心原则：**宽松启用，严格治理；没有证据，不宣称完成。**

## 核心能力

| 能力 | 解决的问题 | 默认行为 |
|---|---|---|
| Direct-first | 避免简单任务被流程拖慢 | Agent 直接执行，不创建任务控制状态 |
| Plan 生命周期 | 方案容易丢失、过期或无法追溯 | 按需创建冻结 JSON、Markdown 和索引 |
| Knowledge 生命周期 | 项目事实缺少来源、更新和冲突管理 | 只记录有 `source_refs` 的可复用事实 |
| Acceptance 生命周期 | 测试、运行、安装和用户验收容易混为一谈 | 按标准和证据层逐条记录真实结果 |
| ADR 生命周期 | 架构决策口头约定，容易失考或被悄悄推翻 | `adr create` 登记（定稿不可改），失效经 `adr settle` 归档 |
| `assets-check` | 四类资产、脚本卫生与跨资产关系分散检查，容易漂移 | 本地、pre-commit 和 CI 多层持续检查 |
| 安全升级 | 旧版本或用户修改可能被误覆盖 | preview 优先，只覆盖指纹归属明确的文件 |

## 快速开始

### 环境要求

- Git；
- Python 3.9 或更高版本；
- Node.js 与 npm 仅用于开发者运行仓库测试，不是目标项目的运行依赖。

Windows 上 `python3` 可能指向 Microsoft Store 占位符；请改用 `py -3` 或 `python`。受管 pre-commit 已自动探测 `python`/`python3`。

Docs Harness 当前通过源码分发，`package.json` 标记为 `private`，不提供 npm registry 安装入口。

### 1. 获取源码

使用 **Agent Boost** 合仓版本时，克隆合仓并进入 `packages/docs-harness/`，核对 `git rev-parse HEAD`、工作区改动和 `VERSION`（本次为 2.46.5）。下文的 `/path/to/docs-harness` 均指选定的包目录：

```bash
git clone https://github.com/HackSing/agent-boost.git
cd agent-boost/packages/docs-harness
```

独立公开旧渠道与合仓独立。以下命令获取旧公开仓（本次核对为 2.46.4）；合仓更新不会同步旧公开仓，也不会自动更新已安装的旧控制器：

```bash
git clone https://github.com/HackSing/docs-harness.git
cd docs-harness
```

### 2. 初始化新项目

```bash
# 先预览将写入哪些文件（不落盘）
python3 /path/to/docs-harness/scripts/harness.py \
  project init --target /path/to/project --json
# 确认后写入
python3 /path/to/docs-harness/scripts/harness.py \
  project init --target /path/to/project --apply --json
```

初始化会安装受管入口、控制器、资产模块、方案模板和 Git Hook 文件，并创建：

```text
docs/
├── INDEX.md
├── plans/
├── knowledge/
├── acceptance/
└── adr/
```

它不会生成虚构的项目事实或验收结果，不修改业务代码，也不会自动提交或推送。

### 3. 升级已有项目

先从选定的可信包目录预览。以下示例只操作项目，跳过用户宿主配置。

```bash
python3 /path/to/docs-harness/scripts/harness.py \
  project upgrade --target /path/to/project --host skip --json
```

核对 `source` 与受信检出路径、提交一致，`from_version` 对应项目配置，`to_version` 对应预期来源。版本不明时先人工确认。若版本倒退、`apply_completion_possible` 不为真或仍有 `manual_migrations`，停止应用。检查 `changes`，完整备份项目（含未跟踪和忽略文件），再用同一检出执行：

```bash
python3 /path/to/docs-harness/scripts/harness.py \
  project upgrade --target /path/to/project --host skip --apply --json
```

本次修正后的控制器按三段数字版本比较，已有项目版本更高时，预览提示拒绝降级，应用在写入前退出 2。同版可修复。`--source` 用于同版来源，版本不匹配时预览和应用均退出 2。旧公开控制器仍可能将 2.46.5 降至 2.46.4，调用方须独立核对上述字段，不能只看退出码。

应用后运行同一控制器的 `project check --target /path/to/project --json`，检查 `status` 和 `delivery_status`。退出 3（`needs_delivery` / `pending_commit`）表示仍需审查并按项目流程提交受管文件，之后重新检查。需要回退时停止写入，未交付的项目从完整备份恢复，已交付的按项目流程撤销迁移提交并核对备份，用原配套控制器复查。另行改过宿主时还应恢复其独立备份。不要用旧版 upgrade 代替回退。

跨版本升级必须使用新版本源码中的控制器。升级会保留项目正文、四类用户资产、质量账本以及已修改或归属不明的文件。

`project init --apply` 与 `project upgrade --apply` 默认只安装项目文件。命令只读探测用户环境，不弹出宿主选择、不刷新全局脚本和规则、不下载插件。`host_hook.status=needs_host_selection` 是可选提示。自动化可继续传 `--host skip`。

复杂故障先用现有快照、索引和批量检索查清实际调用，沿不变量找首次偏差。复用已有证据，选择最能区分竞争解释的低成本实验。简单问题直接验证。缺工具时用原生检索或注明待测。

防治标 Stop Hook 没有固定复核轮次。仅对同一断言中明确的证据冲突定向补查，例如把已绕过的环节说成根因、未经验证却下定论或保证实测指标、同一量既保持不变又被声称改变。创建计划、回答长短、局部修复、缺少工具记录本身均不触发。可见文本规则无法判定代码正确性，跨句、不同措辞或隐含冲突可能漏检，引用也可能误判。同轮防重，异常放行。

要安装或刷新用户级防治标 Stop Hook，先运行 `python3 scripts/harness.py project upgrade --target <项目路径> --host codex --json` 核对 `host_hook.planned_files`，再加 `--apply`。首次安装也支持 `project init --host <宿主>`。支持 `antigravity`、`claude-code`、`codex`、`qoder`、`zcode` 和 `deepseek-harness`。这些环境共用 `~/.docs-harness/hooks/plan_root_cause_hook.py`。Python 3.9/3.10 可直接安装 Codex 钩子，支持空配置、简单表及单行字符串、布尔值和整数。遇到数组值、内联表或多行字符串等复杂 TOML 时，会在写入项目前停止。可用 `--host skip` 仅升级项目。若本机已有 Python 3.11+，可用它运行同一命令，由内置的 tomllib 解析。不会搜索其他解释器或联网安装。已有禁用项保持禁用。命令归属不清或无法安全解析时停止宿主配置，请检查用户目录下的 hooks.json 和 config.toml。

显式选择 `--host antigravity --apply` 只同步宿主钩子和 Docs 规则，不拉取、刷新或启用加速器。`~/.gemini/config/rules/docs-harness-workflow.md` 支持独立使用，按实际可用工具路由。没有插件阅读规则时，预算内最多 300 行整读，陌生长文件先定位再分段读。300 行是为长行和上下文预留余量的建议，已知范围可直接读。

确实需要旧 agy-fast 时，先用 `python3 scripts/harness.py plugin audit --source-dir <本地候选目录>`，再用 `python3 scripts/harness.py plugin upgrade --source-dir <同一目录> --apply`。省略目录会尝试联网。升级重新审查、锁定后台更新为 notify 或保留 off，保留自定义 `rules/AGENTS.local.md`，不自动启用。若已安装的 `rules/AGENTS.md` 与候选内容不同，升级以 `rule_conflict` 停止，请先备份并核对差异。已禁用、已有 agent-fast 目录或配置启用、配置异常或设置 `DOCS_HARNESS_SKIP_HOST_PLUGINS=1` 时跳过安装。

### 4. 启用提交前检查

```bash
cd /path/to/project
sh scripts/githooks/setup.sh
```

该命令将仓库本地 `core.hooksPath` 设置为 `scripts/githooks`。之后每次提交都会运行：

```bash
python3 scripts/harness.py assets-check --target . --fast
```

### 5. 验证安装

```bash
python3 scripts/harness.py project diff --target . --json
python3 scripts/harness.py project check --target . --json
python3 scripts/harness.py self-test --target . --json
python3 scripts/harness.py assets-check --target . --strict --json
```

理想结果是 `project diff` 返回 `changes=[]`，其余检查没有红色问题。`project check` 返回退出码 3、状态为 `needs_delivery` 时，表示受管文件尚未提交，不代表安装失败；提交后才能取得 `clone_ready=true`。

## 工作方式

### 默认任务路径

```text
用户提出任务
    ↓
Agent 读取必要事实并直接工作
    ↓
仅在需要时创建或消费项目资产
    ↓
运行最小充分的真实验证
    ↓
明确报告已验证、待用户验证和未覆盖层
```

简单任务不要求 Plan、Knowledge 或 Acceptance。复杂任务通过资产形成可追溯闭环，长期架构决策用 ADR 登记：

```text
Knowledge：提供有来源、可冲突检测的项目事实
       ↓
Plan：基于当前事实形成可执行方案
       ↓
Acceptance：验证实施后产生的真实结果
       ↓
当前源码与事实经证据确认后更新 Knowledge
```

### Plan 生命周期

```text
初始化 → 选择模板 → 创建 JSON/Markdown → 执行引用
→ settle 收尾 → 废弃/替代 → 归档 → plan check
```

复杂任务先选择 Level 与 Profile：

```bash
python3 scripts/harness.py plan select --target . \
  --complexity complex --surface architecture --json
```

- Level：`none | brief | full`；
- Profile：`general | frontend_ui | backend_service | bugfix | architecture | migration_release`；
- Full Plan 必须声明 `acceptance_required=true|false` 与 `knowledge_impact=updated|unchanged`。

创建和结项：

```bash
python3 scripts/harness.py plan create --target . \
  --level full --profile architecture --complexity complex \
  --content content.json --output docs/plans/task.json --json

python3 scripts/harness.py plan show --target . \
  --plan docs/plans/task.json --json

python3 scripts/harness.py plan settle --target . \
  --plan docs/plans/task.json --status implemented \
  --governance-input plan-governance.json --json
```

`plan create` 会同时生成冻结 JSON、可读 Markdown，并维护 `docs/INDEX.md`。`execution_projection` 是完整 `content`；`plan show` 可在长任务或上下文压缩后重新读取。已实施方案留在活目录作为追溯记录；废弃或被替代的方案成对移入 `docs/plans/archive/`。

无伴随 JSON 的手写方案同样直接 `plan settle`：只改横幅与归档，不做治理终验、不接受 `--governance-input`，不得为结算手工补造冻结 JSON。关键符号已全部落地但仍在推进的部分交付方案，按 `plan check` 的 WARN 提示把横幅改为 `状态：有效-部分交付（YYYY-MM-DD 核对）`，30 天内不再提示。

### Knowledge 生命周期

```text
初始化 → 从当前真源创建 → 登记来源与关键符号 → query 消费
→ update 与冲突检测 → deprecated/superseded → 归档 → knowledge check
```

按需查询：

```bash
python3 scripts/harness.py knowledge query --target . \
  --query "运行时所有权由哪些模块负责" --json
```

创建、更新和检查：

```bash
python3 scripts/harness.py knowledge create --target . \
  --input knowledge.json --output docs/knowledge/runtime-owner.json --json

python3 scripts/harness.py knowledge update --target . \
  --input knowledge-v2.json \
  --knowledge docs/knowledge/runtime-owner.json --json

python3 scripts/harness.py knowledge check --target . --json
```

每条事实必须引用项目内已存在的 `source_refs`。当前源码、运行态和真实产物始终高于 Knowledge 资产；Harness 不凭模型猜测自动写入事实。

### Acceptance 生命周期

```text
初始化 → 创建目标与 criteria → 绑定 Plan/Knowledge
→ record 真实结果 → pending/passed/failed → reaccept/替代
→ settle/归档 → acceptance check
```

```bash
python3 scripts/harness.py acceptance create --target . \
  --input acceptance-target.json \
  --output docs/acceptance/task.json --json

python3 scripts/harness.py acceptance record --target . \
  --input acceptance-result.json \
  --acceptance docs/acceptance/task.json --json

python3 scripts/harness.py acceptance settle --target . \
  --acceptance docs/acceptance/task.json --status passed --json
```

验收层级不能相互替代：

| 层级 | 证据范围 |
|---|---|
| L1 | 源码、类型、编译或静态合同 |
| L2 | 聚焦测试或仓库级全量测试 |
| L3 | 本地应用或服务真实流程 |
| L4 | 构建、包或安装产物 |
| L5 | 真实设备行为，或与其分离的用户确认 |

Behavior Acceptance 使用 `focused_test | repository_full_test | local_runtime | package_or_install | real_device` 作为 `evidence_layer`。只有收到用户明确确认后，才能使用 `--user-confirmed` 登记 User Acceptance 通过。

## 多重治理机制

```text
创建/更新边界校验
        ↓
settle 关系终验
        ↓
assets-check 统一检查
        ↓
pre-commit --fast
        ↓
GitHub Actions --strict
```

`assets-check` 聚合 Plan、Knowledge、Acceptance、ADR 领域检查、ScriptHygiene 脚本卫生扫描及其跨资产关系：

- FAIL 始终返回失败；
- WARN 默认提示，在 `--strict` 下返回失败；默认按类别聚合为 `warning_summary` 并只显示 5 条可行动预览，`--verbose` 查看全部，JSON 始终保留完整列表；
- `--fast` 跳过 Plan 的源码符号存活与 Git 时效慢检查；
- ScriptHygiene 对 tracked 脚本（`*.sh`/`*.iss`/`*.bat`/`*.cmd`/`*.ps1`）做全仓字节级混合行尾扫描，同一文件混入 CRLF 与裸 LF 即 FAIL；目标非 git 仓库时跳过（checked=0，不产 WARN）；
- 零资产项目只要目录结构完整即可通过；
- 不根据 Git diff、提交信息或任务关键词推断“必须创建资产”。

## 命令参考

| 命令 | 用途 |
|---|---|
| `project init` | 初始化受管入口、四类资产目录与项目级文档骨架 |
| `project upgrade` | 预览或应用单向升级 |
| `project diff` | 只读查看安装态与来源包差异 |
| `project check` | 检查版本、指纹、结构、项目文档和 Git 交付状态 |
| `project uninstall` | 预览或移除所有权明确的受管程序 |
| `knowledge create/update/query/show/settle/check` | 管理 Knowledge 生命周期 |
| `plan select/create/show/list/amend/settle/check` | 管理 Plan 生命周期，check 检查 Plan 文档、索引、符号与链接 |
| `acceptance create/amend/record/show/list/settle/check` | 管理 Acceptance 生命周期 |
| `adr create/amend/show/settle/check` | 管理架构决策记录（ADR）生命周期（定稿不可改） |
| `assets-check` | 统一检查四类资产、ScriptHygiene 脚本卫生与跨资产关系；`--verbose` 输出全部 WARN |
| `report check` | 校验当次收尾报告是否含改动路径、验证命令/退出码、验证层级与未覆盖项 |
| `checklist check` | 校验进度清单：无 Plan 验四要素（改动文件与符号/禁碰边界/已知陷阱/验收命令与层级）+ 勾选项，有 Plan 验路径 + 勾选项 |
| `runtime check` | 硬校验运行态证据包：流程、状态/数据矩阵、UI 视觉/交互/文案/可访问性、对抗探测与缺陷复验 |
| `usage report` | 聚合本地命令调用、真实失败率、WARN 率与收尾报告完整率 |
| `self-test` | 运行安装副本的内置合同检查 |
| `release sync` | 检查版本真源是否一致（--strict 强制 CHANGELOG 顶部版本一致） |

完整输入 Schema、状态机和退出语义见 [docs/contracts.md](docs/contracts.md)。

## 安全与兼容边界

- `project init`、`upgrade` 与 `uninstall` 默认只预览，只有 `--apply` 才写入（2.22.0 起 `init` 也遵守这一约定）；
- 不使用旧项目中的旧控制器执行跨版本升级；
- 用户修改或归属不明的文件失败关闭，不强制覆盖；
- pre-2.0 项目只通过当前控制器执行单向迁移，不继续运行旧任务控制流程；
- Git 提交、推送、发布、签名、设备和用户可见验收是独立交付层；
- 宿主兼容：旧版 DSH 宿主客户端预设在修复前（≤ 2026-08-18 构建）用 scope 静态 `complete: true` 压制全部插件 prompt section，本插件治理段整个会话不可达；修复版（相位化密封）起治理段在锚定建立后正常注入，harness_plan_* 经 `extraIndex` 可搜索解锁。

1.x 项目迁移请先阅读 [2.0.0 单向迁移指南](docs/migrations/v2.0.0.md)。

## 仓库结构

```text
docs-harness/
├── scripts/harness.py           # CLI 控制器
├── scripts/*_assets.py          # Knowledge/Acceptance/ADR 与共享资产逻辑
├── scripts/asset_checks.py      # 统一检查和跨资产关系
├── scripts/plan_governance.py   # Plan v3 治理合同
├── scripts/script_hygiene.py    # ScriptHygiene 脚本混合行尾扫描
├── scripts/githooks/            # 入库 Git Hook
├── plan-templates/              # Level 与 Profile 模板
├── docs/                        # 产品、合同、测试和四类资产
├── tests/                       # Python unittest 回归
└── .github/workflows/           # GitHub 严格检查
```

## 开发与验证

```bash
npm test
npm run self-test
npm run pack:check
python3 scripts/harness.py assets-check --target . --strict --json
```

发布检查覆盖仓库回归、源码自检、严格资产检查、打包和下游升级。最新命令、结果与未覆盖层记录在 [测试策略与证据](docs/testing.md)；源码测试、Git 提交、远端 CI、下游同步、安装包和用户验收不能互相替代。

## 文档

- [文档导航](docs/README.md)
- [架构设计](docs/architecture.md)
- [意图路由](docs/routing.md)
- [CLI 与资产合同](docs/contracts.md)
- [测试策略与证据](docs/testing.md)
- [更新日志](CHANGELOG.md)
- [Docs Harness 2.7.0 实施方案](docs/plans/docs-harness-assets-governance-2.7.0.md)

## 参与项目

欢迎通过 [Agent Boost Issues](https://github.com/HackSing/agent-boost/issues) 报告可复现问题，并通过 Pull Request 提交聚焦、带测试和文档同步的改动。请勿在 Issue、日志或验收资产中提交密钥、Token、私人对话或原始用户数据。

## 许可证

本项目采用 [MIT License](LICENSE) 开源。
