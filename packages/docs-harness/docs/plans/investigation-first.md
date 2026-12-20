> 状态：已实施-仅追溯（代码已是真源，2026-12-20 核对）
> 最近修订：2026-12-19 — 已完成实现与隔离验证，按用户意图优先保留完整判断规则。
<!-- docs-harness:plan-document/v1 -->

# 首轮按证据调查，Stop 仅补实质缺口

- 冻结合同：`sha256:974452becf60801efc188669633e27b5442c3093161f2f837f3fe3aa6a732bea`
- 关键符号：`evaluate_stop`、`_extract_turn_summary`、`CHALLENGE_REASON`

## 背景

基线 origin/main 1cf519f。installer/planner.mjs 通过 buildRoutingRulesMarkdown 安装 Fast 宿主规则，Docs 项目由 scripts/agent_prompt.md 生成入口，Antigravity 另读 host_rules.py。现有 evaluate_stop 对建计划、方案标题、特判措辞均可固定打回一次，明明已有证据也会续跑。首轮缺少区分实际调用和候选定义、以不变量排除不相干原因的引导。

## 目标

在第一次调查时缩小搜索范围、检验竞争解释，证据足够即停。降低重复读和无效续跑，不以字数声称节省真实 token。

## 非目标

- 不诊断或改动业务仓，不引入模型调用、采集、外部服务或额外索引，不写本机宿主，不推送发布。

## 成功标准

- 完整证据、合理小修、明确待测和仅创建计划不触发。存在可观察的因果矛盾或无依据定论时只追问对应判别证据，同轮去重。
- 脱敏回放同时公布漏检与误报。隔离安装检查调查指引可见、无重复，双包回归通过。

## 执行范围

- Fast 路由规则与实际安装入口。Docs 受管项目提示、故障路由、Antigravity 规则、共享 Python Stop 与 DSH 桥接、测试和文档。

## 执行内容

- 冻结计划并发布工作项 26，保存基线。先用同一组输入回放旧钩子，标注是否有具体缺口。
- 首轮先区分简单和复杂。复杂时用已有索引、批量符号与引用检索定位实际入口、边界和首个偏差，只补关键切片。能力不可用时用原生工具。
- 让 Stop 依赖可观察的证据缺口，删除通用复核触发，保留协议、显式豁免、单轮防重和失败放行。
- 在临时 HOME 验证安装、协议和回放，构建并跑双包测试，登记验收再结算。

## 执行进度

```json
{
  "completed_steps": [
    "计划快照 7885fd2 已交工作项 26",
    "完成前置路由、证据引导和定向补查。按用户要求放宽 Pi 与 DSH 简报预算，保留完整判断规则。",
    "隔离安装、双包回归、17 例基线对照已完成。隐含不变量漏检 1 例，不外推真实 token。详见 docs/runtime-verification/investigation-first/README.md。"
  ],
  "remaining_steps": []
}
```

## 流程图

```mermaid
flowchart TD
 A[故障] --> B{边界明确吗}
 B -->|是| C[局部验证]
 B -->|否| D[批量查入口与首次偏差]
 D --> E{工具可用吗}
 E -->|否| F[原生检索或标待测]
 E -->|是| G[选择最小判别实验]
 F --> G
 C --> H{具体缺口}
 G --> H
 H -->|有| I[只补该证据]
 H -->|无| J[结束]
 I --> J
 I -->|异常| K[放行并回退]
```

## 体验/操作者路径

用户描述故障，助手先给最有区分力的观察或实验，区分实证、推测、待测和候选改进。缺工具就说明缺口。只改证据支持的位置，答复无需固定格式。

## 模块划分与接口骨架

- Fast buildRoutingRulesMarkdown(host, tools) 复用工具路由，经安装器传到各宿主。Docs agent_prompt.md 和 host_rules.py 负责项目与全局工作流，避免重复要求。
- scripts/plan_root_cause_hook.py 的 evaluate_stop(payload) 复用 _extract_turn_summary，返回现有 block 或 continue，DSH 经 dsh_root_cause_plugin.mjs 适配。

## 验收方案

- 渐进反例：输入框宽度变三分之一且重影。裸图与分流不能证明要加网格；原点丢失导致的平移不能解释缩宽；绕过树的路径不能归因深度 8 或 350 节点；底层拾取可复用，裁切必要性和 2 毫秒、0 像素、80% 均待测。
- 独立跨层反例、无工具、简单修复、充分证据及过度设计分别判定。基线和新版使用相同载荷、工具轨迹与标签，计补查、关键漏项、误报和注入字节；固定轨迹重复读按同路径同切片计，不能据此推断模型实际节省。
- 临时目录构建安装，多宿主验证前置规则和 Stop 正反例，尽量用本地宿主加载器。无真实模型数据时单列限制。

## 验证范围与命令

```json
{
  "mode": "repository_full",
  "commands": [
    "npm run build",
    "npm run test:fast",
    "npm run test:docs",
    "npm run test:installer"
  ],
  "reused_passed_evidence": [],
  "layers": [
    "repository_full_test",
    "local_runtime",
    "package_or_install"
  ]
}
```

## 是否需要 Acceptance 资产闭环

```json
true
```

## Knowledge 影响

unchanged

## 约束与已知陷阱

- 初始 git status 干净。保留自定义规则、宿主协议和原有豁免。不得混淆定义与运行路径、提示开销与真实账单。

## 风险与回滚

- 自由文本可能漏判，避免扩大关键词表。若误拦或安装冲突，回退实现提交并重新构建临时包；保留冻结计划与历史数据。

<!-- docs-harness:plan-governance:start -->
## 资产治理

- 关联验收：`docs/acceptance/investigation-first.json`
- 需要 Acceptance：true
- Knowledge 影响：unchanged
<!-- docs-harness:plan-governance:end -->
