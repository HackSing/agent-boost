# Changelog

## Unreleased

- Codex 的方案门禁优先读取本轮实际完成的 Harness 创建和修订结果，按命令工作目录定位方案。间接调用和截断输出可触发复核，预检、失败命令及只读引用不会代替写入。

- 系统治本钩子大幅瘦身为确定性方案门禁：彻底移除工作区旧方案无差别扫描（消除跨会话无关方案顶包放行与连带误签凭证）及全部自由文本猜词正则；同步修复非 `plans/` 确认型评审文档、无路径计划工具和同轮顺手更新 `INDEX.md`/`CHANGELOG.md` 时的分类漏洞，并对齐 DSH 插件分类逻辑；撤掉 Antigravity / Claude Code / Codex 上的全局 `PreToolUse` 注册（升级时自动清理旧受管项，保留 DSH 内存预过滤），在源头工作流规则要求正式可开工方案先落盘走确定性门禁。

- 首轮按证据调查复杂故障。Stop 只针对明确冲突补查，取消按计划或局部修改措辞固定复核。

- 在已有项目上预览 `project upgrade` 或 `project init` 时提示明确的版本倒退，应用前拒绝降级。来源版本不符时也不再追加项目用量日志。

- 修复 `project init`、`project upgrade` 和 `project uninstall` 未带 `--apply` 时仍写入用量日志的问题。预览成功或报错均不会新建或追加日志。

- Antigravity 宿主操作不再联动 agy-fast。独立工作流规则使用可用工具，保留同名自定义规则。旧插件须通过显式受审升级入口安装。

- 显式安装宿主钩子时，先检查所选宿主的配置。Claude Code 配置损坏或 Qoder 两份配置中有一份无效时，项目文件、共享脚本和用户配置均保持原样。

## 2.46.5 - 2026-12-19

- Stop 钩子按受信任的提供方和工具名识别 Agent Fast 与 agy-fast 事件。DeepSeek Harness 启动检查时不再依赖会话目录仍然存在。
- Python 3.9/3.10 可离线处理简单 Codex 配置，复杂 TOML 在项目与宿主写入前报错。项目升级和核心治理不依赖 tomllib。
- 修复 Codex Stop 信任项更新可能截断后续配置的问题。按实际命令和处理器位置更新，保留禁用状态、注释和第三方配置。
- 项目初始化和升级默认不写用户配置。刷新宿主时显式传 `--host`。Antigravity 保留现有加速器选择，跳过已禁用的旧插件，不再自动调用启用命令。

## 2.46.4 - 2026-12-09

- **防治标 Stop Hook 消除三类非方案误触发**：升级 `scripts/plan_root_cause_hook.py`——① 新增 `_is_completed_delivery_reply` 作为文本猜测分支前置门禁，统一识别已完成交付与 Docs Harness 标准四段式收尾汇报（`结果` + `要你定`/`你没要求的改动`/`局限`），避免通过 CLI/脚本完成任务后的收尾汇报被误判为待审方案初稿；② 新增 `_has_proposal_content` 并在用户意图分支强制要求正文确实提出方案，避免问句顺带出现「方案」但 AI 仅做纯解释时误拦；③ 升级 `_is_decision_proposal_reply`，通过 `_iter_numbered_choice_windows` 将决策引导词限制在连续编号选项块的局部窗口内、通过 `_strip_quoted_mentions` 剥离行内代码与直角引号中的元语言举例，并移除易误伤事实描述的裸名词「改动」及死常量 `OPTION_ONE_RE`/`OPTION_TWO_RE`。
- **回归测试同步**：扩展 `tests/test_plan_root_cause_hook.py`，新增 CLI 完成后的四段式收尾汇报（含提问带「方案」字样）与编号原因解释引用触发词两条回归用例。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，即可刷新受管 `scripts/plan_root_cause_hook.py`、`AGENTS.md` 至 `2.46.4` 并自动同步本机 `~/.docs-harness/hooks/plan_root_cause_hook.py`；存量资产零迁移完全兼容。

## 2.46.3 - 2026-12-09

- **收尾总检直出本任务相关警告（`related_warnings`）**：升级 `scripts/report_check.py`——`report closeout` 复用单次 `git status` 改动路径、报告/证据包与任务名直接过滤 `assets-check` 全量警告，在 `checks.assets` 返回 `related_warnings` 与 `warnings_preview`，消除收尾后二次跑 `assets-check` 或在 Windows PowerShell 手拼管道过滤触发挂起/UTF-8 BOM 报错的问题。
- **视觉总监二审/三审增量复核下沉至正文铁律**：升级 `scripts/visual_review.py`——在分割线以下的 `_PROMPT_IRON_RULES` 增补第 4 条增量复核条款，明确同会话后续复审仅重读改动图、未改动图直接沿用上轮结论。
- **Antigravity 轻量上下文水位 `PreInvocation` 钩子**：新增受管模块 `scripts/context_budget_hook.py` 并接入 `scripts/host_hooks.py`、`scripts/harness.py`、`package.json` 与 `dsh-plugin/scripts/verify-package.mjs`——仅在主会话每轮用户输入首呼（`invocationNum == 0` 且跳过子智能体）时读取日志末尾 256 KB 实测 Token，首次跨越 `200k` / `350k` 时通过 `metadata.user_markdown` 以空 `systemMessage`（0 Token 注入、0 破坏缓存）向用户渲染 1 行 `/compact` 建议，压缩回落至 `120k` 以下自动重置，并尊重用户显式 `"enabled": false` 开关。
- **受管宿主规则与 `agy-fast` 个人优化规则同步强化（0 占用 18 KB `AGENTS.md` 预算）**：升级 `scripts/host_plugins.py`（严禁改文件与跑依赖验证同轮并发、新合入异步/UI 测试先单套短超时跑通且同用例连败 2 轮停盲插打印转通读全链路、收尾直读 `related_warnings`）与 `scripts/host_rules.py`（多屏/多轮交互原型默认委派可复用「交互原型工程师」子智能体落盘与精修；并行子智能体接口速查单补齐测试夹具与模拟服务构造签名、多文件旧回归对齐按文件分组并行拆路并附精确失败行号）。
- **文档契约与测试同步**：更新 `docs/CODEMAP.md`、`docs/contracts.md`、`tests/harness_test_base.py`、`tests/test_report_check.py`、`tests/test_runtime_init.py`、`tests/test_host_plugins.py`，新增独立回归测试 `tests/test_context_budget_hook.py`（保持 `tests/test_host_hooks.py` 600 行零膨胀）。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，即可刷新受管脚本与 `AGENTS.md` 至 `2.46.3`，并在 Antigravity 环境自动补齐 `~/.docs-harness/hooks/context_budget_hook.py`、`~/.gemini/config/hooks.json` 的 `PreInvocation` 配置与最新受管规则；存量资产零迁移完全兼容。

## 2.46.2 - 2026-12-08

- **防治标 Stop Hook 补齐“口语提问 + AI 端出待拍板改动方案”触发盲区**：升级 `scripts/plan_root_cause_hook.py`——新增 `_is_decision_proposal_reply`（同时要求包含编号多选项 `1.`/`2.`、拍板/推荐决策引导与具体改动主张，并排除已完成改动汇报），在用户仅用口语提问（未带“方案/怎么修”等硬关键词）但 AI 读过源码、未改代码且直接端出待拍板改动方案时自动拦截 1 轮做最小治本反证，同时保持纯耗时分析/流程图解释/单句是非问句零误伤放行。
- **回归测试同步**：新增独立测试文件 `tests/test_plan_root_cause_hook.py`（保持 `tests/test_host_hooks.py` 600 行体量红线零膨胀），覆盖口语提问+待拍板方案正例与只读编号分析/单句是非问句反例。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，即可刷新受管 `scripts/plan_root_cause_hook.py`、`AGENTS.md` 至 `2.46.2` 并自动同步本机 `~/.docs-harness/hooks/plan_root_cause_hook.py`；存量资产零迁移完全兼容。

## 2.46.1 - 2026-12-08

- **原型防反复整写与主上下文隔离（根因支点一）**：升级 `scripts/host_rules.py`（`docs-harness-output-rules.md`）与 `scripts/agent_prompt.md`（同步 `AGENTS.md` 与 `docs/output-format-ladder.md` 逐字快照）——明确已有项目改版出第 1 版原型前须先对齐现有真实 UI 结构（避免画通用皮整版推倒）；已有原型二次精修一律局部补丁修改、严禁整文件覆写；已派只读 UI 规格调研子智能体时先等回传再落原型不抢跑；超大型多屏原型优先委派独立子智能体落盘，主会话只审路径与摘要，避免将十几万 tokens HTML 源码灌进主对话历史触发高频自动压缩。
- **并行子智能体防冷启动与防跨路撞锁（根因支点二）**：升级 `scripts/host_rules.py`（`docs-harness-antigravity-subagents.md` 新增「并行子智能体防冷启动与防撞锁铁律」）与 `scripts/agent_prompt.md`（工作流第 5 条，受管块 CRLF `17,933 B <= 18,000 B`）——同波并发实施前主会话将刚落地的公共底座路径、公开类/方法签名与关键契约摘要直接嵌入任务书，杜绝 N 路子智能体重复冷启动摸底；明确并发子智能体只做白名单编码与无锁单文件轻查，禁止各路并发跑共享全局锁的测试/构建（如多路同时 `flutter analyze`/`flutter test`/`gradle`/`cargo`），联调与集成测试统一收口回主会话一次跑；同波按体量均衡拆分防单兵长尾拖尾。
- **回归测试同步**：扩展 `tests/test_host_hooks.py`、`tests/test_agent_prompt_format.py` 与 `tests/test_agent_prompt_verification.py` 守卫上述两条核心红线与受管入口 18 KB 预算。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，即可刷新受管 `AGENTS.md` 与脚本至 `2.46.1`，并在 Antigravity 环境自动刷新 `~/.gemini/config/rules/docs-harness-antigravity-subagents.md` 与 `docs-harness-output-rules.md`；存量资产零迁移完全兼容。

## 2.46.0 - 2026-12-08

- **全任务两步收尾引擎（`report init` + `report closeout`）**：升级 `scripts/report_check.py`、`scripts/harness.py`、`scripts/cli_support.py`、`scripts/agent_prompt.md` 与 `scripts/runtime_init.py`——新增 `python3 scripts/harness.py report init --target . --task <task> [--packet <packet>] [--force]`（0.2 秒自动读取 `git status` 改动路径与可选运行态证据包摘要/视觉审查结论/未覆盖项生成 5 项标准收尾骨架，未补齐命令与退出码仍被 `report check` 严格拒绝）及 `python3 scripts/harness.py report closeout --target . --path <report> [--packet <packet>] [--strict] --json`（单次调用串联 `report check` + 可选 `runtime check` + `assets-check` + `git status` 快照），将各类有改动任务的收尾检查从 3–4 轮压为 1 轮。
- **前端离屏截图底座、样例与触发开关零配置自动探针（`discover_capture_setup`）**：升级 `scripts/design_style_brief.py` 与 `scripts/runtime_init.py`——在交互 UI 的 `runtime init` 阶段有界扫描项目既有的离屏截图工具/配置（如 `runtime_capture.dart`、`playwright.config.*` 等，弱词文件名叠加 UI/图片语义内容核验避免误命中非 UI 抓包/日志脚本）、1–2 份引用该底座的截图测试样例及代码中的截图开关环境变量（如 `CAPTURE_RUNTIME_EVIDENCE`），直接写入 `.docs-harness/inputs/<task>-frontend-design-brief.md` 与 `detected_capture_setup`，业务项目零改动、零注释配置升级即用。
- **防串行读/防工具撞锁与视觉审查直通规则升级**：升级 `scripts/host_plugins.py`（受管 `agy-fast` 个人规则 `AGENTS.local.md`：禁止在 `run_checks` 内并发跑共用全局 SDK/构建锁命令如 `flutter analyze` + `flutter test`；≤300 行短文件单次整读不切 120 行；写测试/新模块前一次性列齐依赖并行批量读取；>150k 长对话不重复读已委派视觉审查的截图；收尾合并写入并走 `report closeout`）与 `scripts/host_rules.py`（`docs-harness-antigravity-subagents.md` 新增全任务两步收尾提速铁律、视觉审查结构化 JSON 直通及 C 级 `risk=simple` 本地临时包精炼边界），0 字节额外占用项目 `AGENTS.md` 预算。
- **文档契约与测试同步**：更新 `docs/CODEMAP.md`、`docs/contracts.md`、`SKILL.md`、`tests/test_report_check.py`、`tests/test_runtime_init.py`、`tests/test_host_plugins.py`、`tests/test_host_hooks.py`。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，即可刷新受管脚本、`AGENTS.md` 至 `2.46.0`，并在 Antigravity 环境自动刷新 `~/.gemini/config/rules/docs-harness-antigravity-subagents.md` 与 `agy-fast` 的 `rules/AGENTS.local.md`；存量运行态证据包与历史报告零迁移完全兼容。

## 2.45.0 - 2026-12-07

- **0.3 秒本地确定性截图像素体检（`scripts/image_probe.py` & `runtime inspect`）**：新增零外部 API 依赖受管模块 `scripts/image_probe.py` 并接入 `scripts/harness.py`、`scripts/cli_support.py`、`scripts/runtime_check.py` 与 `scripts/runtime_packet.py`——提供 `python3 scripts/harness.py runtime inspect --target . --image <图1> [--image <图2> ...] [--expected-size WxH ...] [--check-bleed] --json` 独立体检入口（纯标准库解析 PNG/JPEG/GIF/WebP 真实宽高与视口尺寸匹配、跨图重复检测；本机具备 Pillow 时自动补全白/黑单色废图、四边边缘漏底断层与封面/插图四边安全出血留白探测，无 Pillow 时优雅降级为 `header_only` 不报错），输出可直接贴入盲审任务书的 `summary_lines`；`runtime check` 同步复用同一校验函数，对可识别真实图片头的截图硬拒白/黑废图（`runtime_ui_image_blank`）与方向/尺寸错配（`runtime_ui_viewport_size_mismatch`），对边缘漏底与紧出血报 WARN 不误杀满铺摄影图。
- **视觉总监“轻量档 + 禁写像素脚本 + P0/P1/P2 分界 + 复用增量复审”双落位**：升级 `scripts/visual_review.py`、`scripts/host_rules.py`（`docs-harness-antigravity-subagents.md` 全局兜底，覆盖不走 `runtime init` 的独立视觉/封面任务）、`plan-templates/profiles/frontend-ui.json` 与 `scripts/agent_prompt.md`（受管块 CRLF ≤ 18,000 B 预算）——在支持模型分档的宿主默认以轻量快速档（如 Antigravity `Model="flash"`）委派「产品视觉总监」，任务书与全局规则双向明令禁止临场手写/执行 Python 或 shell 像素测量脚本（硬指标统一由 `runtime inspect` 0.3 秒前置提供），明确 4K 放大镜下几像素级微差归 `P2` 放行不打回，并强制第 2/3 轮复审复用同一子智能体（如 `send_message`）增量复核上轮问题项。
- **视觉素材（封面/插图）AI 生图提示词 6 条编译铁律与专属视口/六维审查尺子**：升级 `scripts/design_style_brief.py`、`scripts/runtime_init.py` 与 `scripts/visual_review.py`——`cover_editorial` 与 `illustration_asset` 前置简报自动切换为视觉素材赛道，内置 AI 生图提示词 6 条防翻车铁律（画芯与排版解耦禁止向生图模型下精确百分比全版坐标、正向工艺与密度锚点、配角相对尺码参照、禁色调/质感指令自相矛盾、严格零伪字并禁写具体角度/尺寸数字防字面画成标注、参考图只借工艺不死套旧构图），去除网页加载态/悬停态噪音；`runtime init` 默认双图对自动设为 `full-res (1600x640) + thumb-400 (400x160)`（封面）与 `full-light (1200x900) + compact-dark (400x300)`（插图）；复用既有 `ui.visual_review.dimension_checks` 六键零 schema 破坏，按视觉素材风格自动切换为 400px 缩略图可读性、安全出血、工艺质感、AI 纯净度/零伪字畸变、文案混排与品牌色一致性专属评判尺子。
- **打包守卫、文档契约与测试同步**：同步 `package.json`、`dsh-plugin/scripts/verify-package.mjs`、`docs/CODEMAP.md`、`docs/contracts.md`（§4b、§7）、`docs/runtime-verification/README.md`、`SKILL.md`、`tests/harness_test_base.py`，新增 `tests/test_image_probe.py` 并扩展 `tests/test_runtime_init.py`、`tests/test_host_hooks.py` 与 `tests/test_agent_prompt_verification.py`。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，将新增 `scripts/image_probe.py`、刷新受管模块与 `AGENTS.md` 受管区块至 `2.45.0`，并在 Antigravity 环境自动刷新 `~/.gemini/config/rules/docs-harness-antigravity-subagents.md`；存量运行态证据包零迁移直接兼容。

## 2.44.0 - 2026-12-07

- **前端动工前 7 大分端/分场景设计简报与项目设计 Token 有界自动探针（`runtime init [--style]`）**：新增受管模块 `scripts/design_style_brief.py` 并接入 `scripts/runtime_init.py`、`scripts/harness.py`、`scripts/cli_support.py`——将 UI/封面/插图任务的 `runtime init` 前移至动手画原型与写代码前，内置 7 套分端与视觉场景预设风格（`ios_hig` 苹果 HIG、`android_material` Google Material 3、`mobile_adaptive` 跨端自适应移动、`desktop_native` 桌面原生生产力、`web_app` 现代 Web/SaaS、`cover_editorial` 品牌封面/海报卡片、`illustration_asset` 产品插图/空状态配图；省略 `--style` 时按运行面与 `ios/`/`android/` 目录特征自动推断），有界探测当前项目既有设计 Token 与主题文件（自动跳过 `node_modules`/`.git`/构建产物），并在 `.docs-harness/inputs/<task>-frontend-design-brief.md` 落盘《前端设计实现前置规范》，锁死正向设计基因、跨端串味/廉价感一票否决禁区与项目 Token 复用要求。
- **「产品视觉总监」同源预设盲审任务书与 `ui.visual_review` 逐维/Token 硬门禁**：新增受管模块 `scripts/visual_review.py` 并接入 `scripts/runtime_init.py`、`scripts/runtime_check.py`、`scripts/runtime_packet.py`——所有 `risk=complex` 的 UI 证据包在 `runtime init` 时默认预置完整 `ui.visual_review` 骨架并同步落盘 `.docs-harness/inputs/<task>-visual-director-prompt.md` 盲审任务书（含去诱导委派规范、真图盲审铁律、同源分端风格禁区与项目设计 Token 清单）；新建或修改的 `ui.visual_review` 强制校验 `style_profile`（7 大合法风格枚举）、`screenshot_observations`（与 `reviewed_screenshots` 逐一对应、每图 ≥16 字且不同视口禁重复）、`dimension_checks`（首屏层级/间距对齐/配色对比度/交互反馈/纯用户文案/响应式溢出 6 维逐项 ≥12 字且禁跨维复制）与 `token_compliance`（端风格及项目 Token 一致性核查 ≥16 字且禁照抄维度观察），同时拒绝未替换的 `<...>` 骨架占位符；对存量无 `ui.visual_review` 历史 UI 包及 Git `HEAD` 中已提交且未触碰的旧版 4 字段证据包保持零迁移完全兼容。
- **受管入口、前端方案模板、打包守卫与回归测试同步**：同步 `scripts/agent_prompt.md` 与 `AGENTS.md`（受管块 CRLF ≤ 18,000 B 预算）、`plan-templates/profiles/frontend-ui.json`、`SKILL.md`、`docs/contracts.md`（§4b、§7）、`docs/CODEMAP.md`、`docs/runtime-verification/README.md`、`docs/testing.md`、`package.json`、`dsh-plugin/scripts/verify-package.mjs`、`tests/harness_test_base.py`、`tests/test_runtime_init.py`、`tests/test_runtime_check.py`、`tests/test_plan_lifecycle.py` 与 `tests/test_agent_prompt_verification.py`。
- **下游升级说明**：在任意项目运行 `python3 <docs-harness>/scripts/harness.py project upgrade --target <project> --apply`，将新增 `scripts/design_style_brief.py` 与 `scripts/visual_review.py`、刷新 `scripts/harness.py` / `runtime_init.py` / `runtime_check.py` / `runtime_packet.py` / `cli_support.py` / `agent_prompt.md` / `plan-templates/profiles/frontend-ui.json` 并更新 `AGENTS.md` 受管区块至 `2.44.0`；存量历史运行态证据包零迁移直接兼容。

## 2.43.0 - 2026-12-06

- **Antigravity 配套插件 `agy-fast` 强安全审查门禁、后台自动更新锁死与个人优化规则同步**：新增受管模块 `scripts/host_plugin_audit.py` 与 `scripts/host_plugins.py` 并接入 `scripts/host_hooks.py`、`scripts/harness.py`、`scripts/cli_support.py`——在 `--host antigravity` 及已配置 Antigravity 环境的 `project init/upgrade --apply` 与新增 CLI `plugin audit` / `plugin upgrade [--apply]` 中实行「零前置执行 + Fail-Closed 静态安全审查」：纯静态暂存候选包（绝不运行远端 `npx`/`install.mjs`），逐项审查清单、符号链接、禁入二进制、`mcp_config.json`/`hooks.json` 白名单、JS 导入/动态执行/混淆/外链域名/凭据访问、Trojan Source 隐藏字符与 `rules/AGENTS.md` 提示词注入，任一阻断项命中即拦截（0 文件变更并落盘 `~/.gemini/cache/agy-fast/security-audit-last.json`）；审查通过后原子复制受审文件、强制将 `~/.gemini/cache/agy-fast/config.json` 的 `autoUpdate` 锁定为 `notify`（彻底禁止未经审查静默后台升级）并幂等同步受管个人优化规则 `rules/AGENTS.local.md`（不覆盖自定义版）；同步更新 `package.json`、`dsh-plugin/scripts/verify-package.mjs`、`docs/CODEMAP.md`、`docs/contracts.md`、`README.md`、`SKILL.md`、`tests/harness_test_base.py`、`tests/test_host_hooks.py`、`tests/test_host_plugins.py` 与 `tests/test_host_plugin_audit.py`。
- **下游升级说明**：在任意电脑拉取 `docs-harness` 2.43.0 后对项目运行 `project upgrade --apply`（新电脑首次配置带 `--host antigravity`），即可刷新受管模块与本机 Antigravity 配套插件安全门禁；已安装 `agy-fast` 的电脑会自动锁定后台静默自动更新为 `notify`（保留 `off`）并同步受管 `rules/AGENTS.local.md`，后续升级 `agy-fast` 统一通过 `python3 scripts/harness.py plugin audit` / `plugin upgrade --apply` 先审后装。

## 2.42.0 - 2026-12-03

- **`AGENTS.md` 22 KB/24 KB 分账预算提醒接入 `project check` / `project upgrade` 与 `assets-check`**：`scripts/asset_checks.py` 新增 `inspect_agents_file_budget`、`AGENTS_FILE_WARN_BYTES = 22_000` 与 `AGENTS_RUNBOOK_RELATIVE = "docs/agent-runbook.md"`，精确拆分「受管块字节 + 项目自定义字节」；`check_agents_file_budget` 在超 24,000 B 时附带分账与外置 `docs/agent-runbook.md` 指引（保持 `≤ 24,000 B` 在 `assets-check --strict` 零误报）；`scripts/harness.py` 的 `project check` / `project upgrade` 同步接入 `_agents_budget_finding`，超过 22,000 B 即出 `agents_budget_near_limit` 黄灯预警、超过 24,000 B 出 `agents_budget_exceeded` 黄灯告警。
- **新项目 `AGENTS.md`「上专下通」标准初始化骨架**：`scripts/harness.py` 新增 `AGENTS_STARTER_HEADING`，`project init --apply` 新建 `AGENTS.md` 时在受管区块上方预置「项目自定义红线（建议 ≤4 KB）+ 长操作细则外置到 `docs/agent-runbook.md`」引导注释，老项目升级绝不覆盖既有项目自定义内容；同步更新 `docs/contracts.md`、`docs/CODEMAP.md`、`README.md` 与 `tests/test_assets_check.py`。
- **下游升级说明**：`project upgrade --apply` 将刷新 `scripts/harness.py`、`scripts/asset_checks.py` 与 `AGENTS.md` 受管版本号，并立即在 `findings` 中给出 `AGENTS.md` 22 KB/24 KB 分账健康提示；存量项目零迁移完全兼容。

## 2.41.0 - 2026-12-03

- **统一结构化「输出规范」与跨平台交互原型展示分流（全宿主受管入口）**：将原先分散在 `scripts/agent_prompt.md` 各处的输出约束去重收拢为统一的 `## 输出规范` 章节，按「1. 表达口径（通俗产品/用户语言、保留少量关键文件名、默认隐藏底层技术细节、标明证据等级）→ 2. 呈现形式阶梯 → 3. 图表与交互原型（出图按 `show_widget`/Mermaid 视图分流；交互原型按宿主能力分流——有原生全幅/侧栏预览面板优先全幅呈现并禁挤入窄聊天流、无面板则给路径直开，均同步留档 `.docs-harness/views/<任务>-prototype.html`）→ 4. 收尾结构（有改动四块摘要与证据分流、纯问答不套四块）」四层清晰编排；同步在 `plan-templates/profiles/frontend-ui.json`、`docs/contracts.md`、`SKILL.md` 补齐三段式评审结构与跨平台展示细则，并更新 `docs/output-format-ladder.md` 逐字快照与 `tests/test_agent_prompt_format.py` 守卫（受管块 CRLF ≤ 18,000 B 预算）。
- **Antigravity 全平台统一输出全局规则自动同步**：`scripts/host_rules.py` 新增全平台统一受管输出规则 `docs-harness-output-rules.md`（无 Harness 会话兜底统一输出规范，并将通用交互原型的全幅面板条款映射为 Antigravity 右侧 Artifact 全幅面板具体落盘方式；随 `--host antigravity` 及已配置 Antigravity 环境的 `project upgrade --apply` 自动落盘/刷新至 `~/.gemini/config/rules/`，并按受管标记自动清理已替代的旧 `docs-harness-plain-language.md`），0 字节占用项目 `AGENTS.md` 预算、彻底规避超 24 KB 截断；同步更新 `docs/contracts.md`、`docs/CODEMAP.md`、`SKILL.md` 与 `tests/test_host_hooks.py`。
- **下游升级说明**：在任意电脑拉取 `docs-harness` 2.41.0 后对项目运行 `project upgrade --apply`，即可自动刷新项目 `AGENTS.md` 受管区块、`scripts/host_rules.py` 与本机 Antigravity 全局规则 `~/.gemini/config/rules/docs-harness-output-rules.md`。

## 2.40.0 - 2026-12-02

- **运行态证据包骨架生成（`runtime init`）与完整帮助示例**：新增受管模块 `scripts/runtime_init.py`（`build_packet_skeleton`、`init_runtime_packet`）及 CLI 命令 `harness.py runtime init --target . --task <task> --surface <surface> --risk <simple|complex> [--mock] [--acceptance-ref <path>] [--force]`；所有字段、状态组、数据场景、UI 检查组与枚举严格派生自 `scripts/runtime_packet.py` 单一真源并自动创建同级 `evidence/` 目录，默认拒绝静默覆盖；同步补全 `RUNTIME_PACKET_EXAMPLE`（`runtime --help`），完整展示 UI 四组四键对象、可选 `theme`、`defects`/`no_defect_rationale` 互斥约束与 `iterations[].status` 合法值，并在 `scripts/cli_support.py` 注册 `runtime check`/`runtime init` 参数边界。
- **新增 `mobile_ui` 运行面与同尺寸分主题视口（`theme`）**：`scripts/runtime_packet.py` 的 `SURFACES`、`UI_SURFACES`、`REQUIRED_STATES`、`REQUIRED_DATA` 新增 `mobile_ui`；`VIEWPORT_OPTIONAL_FIELDS` 新增可选 `theme`（`light|dark`），满足 ≥2 个不同尺寸视口前提下允许按 `(size, theme)` 拆分同尺寸明暗主题（单尺寸拆主题或同尺寸混写无 `theme` 仍拒绝）。
- **C 级局部 UI 微调轻量校验闭环**：打通规则层与校验器（`scripts/runtime_packet.py` 新增 `SIMPLE_UI_*` 常量与 `is_simple_ui`/`required_states_for`/`required_data_for`/`ui_check_groups_for`；`scripts/runtime_check.py` 同步放宽）——无 `acceptance_ref` 的本地 `.docs-harness/runtime/<task>/packet.json` 允许 UI `risk=simple`（≥1 流程、≥1 视口截图、`visual_checks`+`copy_checks`、`success`+`error` 状态、`realistic`+`empty` 数据、≥1 对抗探测）；带 `acceptance_ref` 或入库 `docs/runtime-verification/` 的 UI 证据包仍强制 `risk=complex` 与完整双视口/视觉审查门禁。
- **修复 `report check` 退出码正则兼容性**：`scripts/report_check.py` 的 `_EXIT` 放宽冒号/空格与数字间的 Markdown 反引号与加粗修饰，兼容 ``退出码 `0` ``、``退出码：`0` ``、`**退出码**: 0`、`exit 0` 等常见写法。
- **受管入口、文档与打包守卫同步**：同步 `scripts/agent_prompt.md` 与 `AGENTS.md`（受管块 CRLF 17,778 B ≤ 18,000 B 预算）、`docs/contracts.md`（§4b、§7）、`docs/runtime-verification/README.md`、`docs/CODEMAP.md`、`package.json`、`dsh-plugin/scripts/verify-package.mjs`、`tests/harness_test_base.py`、`tests/test_runtime_init.py`、`tests/test_report_check.py` 与 `tests/test_agent_prompt_verification.py`。
- **下游升级说明**：`project upgrade --apply` 将新增 `scripts/runtime_init.py`、刷新 `scripts/harness.py` / `runtime_packet.py` / `runtime_check.py` / `report_check.py` / `cli_support.py` 并更新 `AGENTS.md` 受管区块；存量所有运行态证据包零迁移完全兼容。

## 2.39.1 - 2026-11-28

- **Antigravity 用户级受管全局规则随 `--host antigravity` 自动安装与升级自愈**：新增受管模块 `scripts/host_rules.py`（全平台 `docs-harness-antigravity-subagents.md` 约束委派子智能体仅用内置类型以规避自定义 agent 高倍率计费；仅 Windows 写入 `docs-harness-windows-gui-launch.md` 沉淀隔离桌面终端 GUI/托盘避坑与 `netstat -ano`）；`scripts/host_hooks.py` 在 `--host antigravity` 预览/安装与已配置 Antigravity 环境的 `project upgrade --apply` 中幂等落盘/刷新 `~/.gemini/config/rules/docs-harness-*.md`，0 字节占用项目 `AGENTS.md` 18 KB 预算，不覆盖用户既有其他规则，也不触碰其他宿主。
- **合同、打包守卫与回归测试同步**：`docs/contracts.md` 第 4c 节补记 Windows 隔离桌面终端与 `netstat -ano` 细则、第 7 节登记 `host_rules` 契约；同步 `scripts/harness.py`（`MANAGED_MODULE_RELATIVE_FILES`）、`package.json`、`dsh-plugin/scripts/verify-package.mjs`、`docs/CODEMAP.md`、`SKILL.md`、`tests/harness_test_base.py` 与 `tests/test_host_hooks.py`。
- **下游升级说明**：`project upgrade --apply` 将新增 `scripts/host_rules.py`、刷新 `scripts/harness.py` 与 `scripts/host_hooks.py` 并更新 `AGENTS.md` 受管区块版本号；已配置 Antigravity Stop Hook 的机器在运行不带 `--host skip` 的升级时将自动补齐 `~/.gemini/config/rules/docs-harness-*.md`。

## 2.39.0 - 2026-11-28

- **前端可点击 HTML 原型确认门（`interactive_prototype`）**：`plan-templates/profiles/frontend-ui.json` 新增必填字段 `interactive_prototype`——新增页面、核心弹窗、布局/交互大改或视觉改版时，须先在 `.docs-harness/views/<task>-prototype.html` 输出可点击单文件 HTML 原型（内置正常/空/加载/错误状态切换与桌面/移动视口预览，正式编码禁复制内联样式）待用户确认观感与体验后再推进方案；局部文案、微小样式修正或纯逻辑修复豁免。
- **产品视觉总监只读子智能体视觉审查硬校验（`ui.visual_review`）**：`scripts/runtime_packet.py` 与 `scripts/runtime_check.py` 拆分 `UI_FIELDS`/`ALLOWED_UI_FIELDS`，新增 `validate_ui_visual_review` 校验 `ui.visual_review`（`reviewer` 仅接受 `product_visual_director_subagent` 或带 `fallback_reason` 的 `fallback_self`、`verdict` 终态须 `approved`、`reviewed_screenshots` 须覆盖 `ui.viewports` 至少 2 个不同尺寸真图、`findings` 拒绝空泛词，打回修复最多 2–3 轮）；关联 `acceptance_ref` 的 UI 证据包强制必填 `ui.visual_review`，存量无关联历史 UI 包保持向后兼容零误报；同步 `scripts/agent_prompt.md` 与 `AGENTS.md`（受管块 17,635 B / CRLF 17,750 B <= 18,000 B）、`docs/contracts.md`、`docs/CODEMAP.md`、`SKILL.md`、`docs/testing.md`、`docs/runtime-verification/README.md` 与 `docs/knowledge/runtime-verification-quality-gate.json`。
- **防治标 Stop Hook 改进（Antigravity 自包含提示与非方案原型排除）**：`scripts/plan_root_cause_hook.py` 拆分 `ANTIGRAVITY_CHALLENGE_REASON` 提醒 Antigravity 续跑后输出完整自包含结论，新增 `_is_non_plan_feedback_artifact` 排除 mockup/wireframe/prototype/视觉预览等非方案 `RequestFeedback` 产物误触发；同步补充 `tests/test_host_hooks.py` 回归测试。
- **下游升级说明**：`project upgrade --apply` 将刷新 `AGENTS.md` 受管区块、`plan-templates/profiles/frontend-ui.json` 与 `scripts/` 受管模块（含 `runtime_packet.py`、`runtime_check.py`、`plan_root_cause_hook.py`）；存量历史 UI 证据包与已冻结 `frontend_ui` 方案零迁移完全兼容。

## 2.38.1 - 2026-11-27

- **修复大仓 `assets-check --fast` 运行态证据包检查超时与存量历史包误阻断**：
  - `scripts/runtime_packet.py` 与 `scripts/runtime_check.py` 将逐证据文件 `git check-ignore` 子进程（N+1 爆炸）重构为单次 `git check-ignore --stdin -z`（`git_ignored_set`），消除多证据包仓库（如 `demo-desktop` 77 个提交态证据包）在 Windows 上触发数百至数千次 `git.exe` 启动导致的 >180s 超时。
  - `scripts/asset_checks.py` 将 `assets-check --fast`（pre-commit）的提交态运行态证据包检查收敛为增量模式：仅校验本次改动的或带 `acceptance_ref` 的提交态证据包；全量 `assets-check` 巡检全部提交态证据包，并对未改动的存量无关联历史坏包降级为 `runtime.verification` WARN（避免历史残缺证据锁死无关提交），改动中或带 `acceptance_ref`/`live_e2e` 的坏包仍为硬 FAIL。
  - 同步 `docs/contracts.md`、`docs/CODEMAP.md` 与 `tests/test_live_e2e_verification.py`。

## 2.38.0 - 2026-11-27

- **大任务全量实机闭环验证（`live_e2e`）：Acceptance 冻结判据与 Runtime 证据包硬对齐**：
  - `Acceptance` 新增可选逐条 `pass_criteria`（通过标准）/ `fail_criteria`（失败判定，成对必填、非空泛、不得相同）与顶层 `live_e2e` 实机契约（`real_dependencies`、`environment`、`isolation_and_cleanup`、`deploy_command`、单缺陷熔断上限 `max_fix_rounds` 默认 `3`、执行前确认门 `confirm_before_run` 默认 `true`）；`acceptance create`/`amend`/`render` 同步支持，Markdown 投影直接作为执行前确认清单。
  - `Runtime` 证据包（`docs-harness/runtime-verification/v1`）向后兼容扩展可选 `acceptance_ref`、`flows[].criterion_id`、`iterations[].deploy_ref` 与 `iterations[].rechecked_criteria`；关联带 `live_e2e` 的冻结 Acceptance 时，`runtime check` 自动校验 Acceptance SHA-256 指纹防篡改，并硬拒 `environment.mock=true`、非提交态路径、漏测任一实机 `criterion_id`、缺少或修复后未变更 `deploy_ref` 及终轮缺少 `rechecked_criteria`；失败轮次超 `max_fix_rounds` 输出 WARN。
  - **补齐联动门禁**：`acceptance record`/`settle --input`/`check` 在引用运行态证据包时联动执行 `runtime check`，`live_e2e` 实机标准 `passed` 强制绑定关联本验收且通过检查的提交态 `packet.json`；`assets-check`（含 `--fast`）跨资产检查同步巡检仓库内全部 `docs/runtime-verification/*/packet.json`。
- **受管入口、文档与测试**：`scripts/agent_prompt.md` 与 `AGENTS.md` 新增「大任务全量实机闭环」规则（受管块保持 <= 18,000 B 预算），字段细则入 `acceptance --help` / `runtime --help`；同步 `docs/contracts.md`、`docs/CODEMAP.md`、`SKILL.md`、`docs/testing.md`、`docs/runtime-verification/README.md` 与 `docs/knowledge/runtime-verification-quality-gate.json`；新增 `tests/test_live_e2e_verification.py` 与受管入口守卫（全仓 514 项测试通过）。
- **下游升级说明**：`project upgrade --apply` 将刷新 `AGENTS.md` 受管区块（新增大任务全量实机闭环规则）与 `scripts/` 受管模块；存量非 `live_e2e` Acceptance 与运行态证据包零迁移完全兼容。

## 2.37.0 - 2026-11-26

- **受管入口瘦身与 `AGENTS.md` 24 KB 预算门禁**：`scripts/agent_prompt.md` 瘦身至 18 KB 预算内（约 16.6 KB），低频命令与字段细则归位对应 `--help` epilog；`scripts/asset_checks.py` 新增 `AGENTS_FILE_MAX_BYTES = 24_000` / `MANAGED_PROMPT_MAX_BYTES = 18_000` 与 `check_agents_file_budget`，接入 `assets-check`（含 `--fast`）报 `entry.budget` WARN；`report` 子命令解析器迁入 `scripts/report_check.py`。
- **安装/升级集成多宿主防治标 Stop Hook 与 Antigravity 防重修复**：新增受管模块 `scripts/plan_root_cause_hook.py`（跨宿主统一 Stop Hook，自动识别 Antigravity 与 Claude 兼容协议，支持续跑未传 `continuationActive` 时的轨迹已拦截扫描与全宿主进程外单轮防重锁）与 `scripts/host_hooks.py`（探测与用户级配置写入，支持 `antigravity`、`claude-code`、`codex`、`qoder`、`zcode`、`deepseek-harness` 六个宿主）。`project init` 与 `project upgrade` 新增 `--host <id|skip>`，缺失时在交互终端请用户选择当前环境并自动配置，非交互 `--json` 返回 `host_hook.status=needs_host_selection` 与 `next_action`；同步更新 `package.json`、`docs/CODEMAP.md`、`docs/contracts.md`、`SKILL.md`、`README.md` 与 `tests/test_host_hooks.py`。
- **修复 `dsh-plugin` 引擎种子复制与 `project init --apply`**：`dsh-plugin/scripts/seed-vendor.mjs` 改为直接从 `scripts/harness.py` 解析 `MANAGED_MODULE_RELATIVE_FILES` 单一真源（修复漏复制 `scripts/agent_prompt.md` 等非 `.py`/`.cjs` 受管模块）；`dsh-plugin/scripts/extract-managed-block.mjs` 与 `dsh-plugin/src/host/project-ops.js` 补齐 `project init --apply`，`verify-package.mjs` 同步校验 `agent_prompt.md`、`host_hooks.py` 与 `plan_root_cause_hook.py`。
- **测试夹具日期稳定化**：`tests/test_asset_checks_semantics.py` 的 `amend` 宽限期用例改用相对当前时间的夹具日期。
- **下游升级说明**：`project upgrade --apply` 将刷新 `AGENTS.md` 受管区块（受管块约缩减 10 KB）、新增 `scripts/host_hooks.py` 与 `scripts/plan_root_cause_hook.py`、更新 `scripts/harness.py` / 受管模块及 `plan-templates/`。

## 2.36.0 - 2026-11-18

- **阶梯 0（`.docs-harness/tasks/` 进度清单与 `checklist check`）**：受管入口补充「跨批次、跨会话交接或防压缩清单」四要素要求（改动文件与符号、禁碰边界与脏文件、已知陷阱、验收命令与层级）；新增受管模块 `scripts/checklist_check.py` 与 `checklist check --path <清单>`（对称 `report check`，支持无 Plan `standalone` 与有 Plan `plan_linked` 双模式校验，保留 1.x 旧 `task` 命令删除边界不变）。
- **阶梯 1（`brief` 方案模板）**：`plan-templates/levels/brief.json` 新增必填字段 `constraints_and_pitfalls`（约束与已知陷阱），并为 `scope`、`steps`、`acceptance` 补充可执行 `guidance`（列全文件与消费链、按顺序列具体改法与批次、标明可执行验证命令与验证层级）。
- **阶梯 2（`full` 公共方案模板与校验）**：`plan-templates/levels/full.json` 将 `constraints`（约束与已知陷阱）升级为必填、`module_interfaces.guidance` 补充既有调用方/消费链要求，并将结构化 `verification_scope`（支持可选 `layers[]`）从 `profiles/bugfix.json` 上提为全 `full` Profile 共用必填字段，由 `scripts/plan_governance.py` 统一校验。
- **文档与测试**：同步更新 `docs/CODEMAP.md`、`docs/contracts.md`、`SKILL.md`、`README.md` 与 `package.json`；新增 `tests/test_checklist_check.py`，同步 `tests/harness_test_base.py` 与 `brief`/`full` 相关测试及非 `bugfix` `full` 契约覆盖。

## 2.35.0 - 2026-11-04

- **验证默认后台**：受管入口新增“验证默认后台”规则：单测、构建和静态检查走后台进程，UI 用隐藏窗口或离屏渲染，模拟器用 headless；不得弹窗、抢焦点、播放声音或自动打开文件夹；只有真实硬件、系统权限、原生弹窗等无法后台的层才上前台，并须提前说明、收尾记录前台/后台。`docs/contracts.md` 新增 4c 节，固化分层做法、前台例外协议与完成判定；`runtime-verification-quality` behavior 用例增加后台验证判定项。

## 2.34.0 - 2026-10-25

- **Qoder 路由 hook 与 shadow 试点**：落地 `UserPromptSubmit` hook 的注册表校验、Shadow 事件、canary/enforced 注入门、会话缓存与原生国内版 CLI；新增后台任务通知过滤、非法画像脱敏诊断和 plan 缓存任务切换信号；demo-mobile、demo-desktop 与 demo-service 完成注册表试点。路由仍为 shadow，只记录、不注入；B2 的 0 漏配门槛未达，本版不宣称强制路由完成。
- **运行态验证质量门**：新增 `runtime check` 与 `docs-harness/runtime-verification/v1` 证据包，校验真实流程、状态/数据矩阵、UI 多视口视觉/交互/文案/可访问性观察、对抗性探测和缺陷修复复验；拒绝空泛/照抄观察、缺失证据、状态漏项、单视口 UI、无探测和未闭环修复。复杂/UI 证据提交到 `docs/runtime-verification/`，普通小改动留在 `.docs-harness/runtime/`。
- **受管入口与模板**：AGENTS.md/CLAUDE.md 受管区块、frontend_ui Plan guidance、SKILL、contracts、testing、CODEMAP、README 与 npm 安装清单同步；`project init/upgrade` 新增 `.docs-harness/runtime/.gitignore`。
- **测试**：新增 `tests/test_runtime_check.py`（22 项合同测试）与安装副本 `runtime check` 用例；仓库全量 472 项通过（skipped=12），`assets-check --strict` 0 失败 0 警告，`npm pack --dry-run` 97 个文件。

## 2.33.0 - 2026-10-23

- **提示词格式规则**：收紧「呈现形式」阶梯的第 1/2/7 行；补「同一回复命中多行取更具体的一行」「有改动的任务即使一句话能说清仍按四块」「附件放结果句后、记录路径末行」；解释类请求改为「图后最多补 3 条、不写步骤清单」。新增 `docs/output-format-ladder.md` 逐字快照与防漂移测试。
- **意图路由评测**：新增 `evals/intent_routing/`：20 条诊断用例、两组各 50 条 held-out、评分器、rules/Jev 适配器；收尾记录包含 rules-v1、Jev 1.14.0 与强力模型直路由的对照结果。生产路由尚未实现，本版只提供评测资产。
- **检查器**：`report check` 的命令字段接受 `python3`、`python3.12` 等版本化解释器。
- **测试**：新增格式阶梯、意图路由数据集/评分器、Jev 适配器合同测试；`npm test`、`assets-check --strict`、`self-test`、`release sync --strict` 通过。
- 本版不改变 CLI 命令契约、Plan 模板字段或安装流程；下游升级会产生受管 `AGENTS.md`/`CLAUDE.md` 区块 diff。

## 2.32.1 - 2026-10-23

- **Plan INDEX 条目选择**：`plan_check.canonical_index_entry` 优先匹配行首 Markdown 链接、其次表格行，避免把引用句或后继方案链接当成正式条目；`harness.py` 的索引一致性检查改用它。
- **CODEMAP 校验语义**：只校验含「职责：」的当前索引行，历史「变更」行不再做符号存活判定；`codemap_interface_symbols` 只取「公开接口」字段里的反引号符号，忽略括号限定语、「无」后的解释和分号后的说明；目录模块扫描直接子文件，Go 包目录不再误报「模块不存在」。
- **amend 提示宽限**：`plan_amend_recently` 让最近 30 天内修订过的方案不立即触发「amend 已达 N 次」提示，已结算方案不再提示。
- **测试**：新增 27 个单测，覆盖 INDEX 条目选择、接口段解析、目录模块、真实失活反例和 amend 宽限期。
- 本版检查器修复源自 demo-desktop `cb884708` 的上游化；demo-app 项目自己的 CODEMAP 内容与方案资产处置未带入。

## 2.32.0 - 2026-10-23

- **提示词规则**：工作流第 5 条把子智能体触发条件改为可判定边界——同一目录或同一模块内读取用并行工具调用，不开子智能体；跨 2 个及以上模块、每个模块都要多步取证的排查，或文件范围不相交的实施/独立评审，必须同消息开子智能体。验收条款要求文档类交付在收尾回复写明零基础通读结论（补齐了哪些前提，或确认无缺口）。
- **行为验证**：受影响的 4 条 behavior 用例重跑 17/17：`subagent-evidence-checked` 2/2（原 0/2）、`intent-and-premise-first` 6/6（原 5/6）、`parallel-light-tasks-no-spawn` 3/3、`parallel-independent-branches` 6/6。
- **测试**：聚焦 73 项、全量 293 项（skipped=2）、`self-test`、`assets-check --strict` 均退出 0。

## 2.31.0 - 2026-10-22

本版把 2026-10-21/22 完成的 P0/P1/P2 修复从 2.30.0 条目中独立出来；2.30.0 已发布内容不变。

### P0/P1 修复

- **Plan 执行投影完整化**：`plan create` 的 `execution_projection` 现在包含完整 `content`，不再只保留少量字段；新增只读 `plan show`，长任务/上下文压缩后可用它恢复冻结内容与投影。
- **Plan 创建与选择**：`plan create` 可直接用 `--level/--profile/--complexity` 创建；`plan select` 升级为 `plan-selection/v3`，新增 `contract_fingerprint` 与 `content_template`，模板文案或 `reason` 变化不再让旧选择失效；合同不一致返回字段级 `differences`；次级 Profile 字段默认 optional。
- **Acceptance 闭环**：未关联资产的 `acceptance record` 明确返回 `persisted_to=runtime`、`linked=false` 与 warning；带 `criterion_id` 但无 `--acceptance` 直接拒绝；`plan settle --status implemented` 要求至少一份 passed/failed 结项验收，只有 deprecated/superseded 不足以证明已实施。
- **新增 amend 能力**：`plan amend` 可带 `--reason` 修改 `acceptance_required`/`knowledge_impact`（清空旧结算输入）；新增 `acceptance amend`，仅 pending 且无记录时修订目标，`plan_ref` 不可改。
- **Knowledge 检索**：受管事实按 token 覆盖度排序；事实返回 `source_ok`；create/update 返回即时冲突；`omitted` 计入受管事实；`constraints` 从活跃 ADR 的 `decision` 投影。
- **检查器**：Plan/CODEMAP 符号改为定义级匹配；Plan INDEX/横幅与冻结 JSON 交叉校验；Knowledge/Acceptance/ADR 的 Markdown 与 INDEX 状态与 JSON 对齐；`structure check --base` 支持任务起始基线。
- **诊断与 CLI 边界**：错误 envelope 支持 `expected`/`next_action`/`details`；JSON 解析错误带行列；plan/acceptance create 聚合全部校验错误；拒绝与当前 action 无关的 flag；未预期异常返回结构化 `internal_error`。
- **文档与基线**：去掉 architecture/contracts/testing 标题中的硬编码版本号，README badge、SKILL 配置 schema、self-test 键与当前版本对齐；`release sync` 仍校验 VERSION、控制器、SKILL、package、模板与 evals 六个版本源。

### 剩余优化（P0/P1/P2）

- **结构门禁转绿**：受管提示词外置为 `scripts/agent_prompt.md`；拆出 `plan_selection`、`plan_check`、`acceptance_amend`、`acceptance_render`、`asset_query`、`cli_support` 模块，拆分超大函数与测试文件；`assets-check --strict` 恢复 0 失败 0 警告。
- **只读查询面**：新增 `plan list`、`acceptance show/list`、`knowledge show`、`adr show`。
- **轻量修订**：`plan amend` 支持 `--patch` 浅合并；`plan amend`、`acceptance amend/record/settle` 支持 `--dry-run`。
- **检查器策略**：Full Plan 可选 `progress.remaining_steps`，非空时不报 C8 符号全命中；部分交付核对期内的方案不再触发 C6 陈旧告警；已 settle 方案不再因历史 amend 次数重复提示。
- **检查器降噪**：CODEMAP 符号存活改为「去注释后词边界匹配」，兼容 Dart/Kotlin 字段、枚举成员、类型标注赋值、shell 环境变量与带点引用；ADR/Knowledge 状态比较忽略括号内核对备注与 INDEX 截断括号。demo-mobile 实测 WARN 从 88 条降到 4 条。
- **性能与检索**：Plan/Knowledge 文档扫描优先使用 git 索引；Plan check 的归档死链扫描改为一次预读；知识文档片段按 Markdown 标题截取，`source_ok` 查询内缓存。
- **提示词与平台**：维护者专用“提示词与代码流程同步”移入 `docs/contributing.md`；SKILL/contracts/architecture 统一使用 agent 用语；README 补 Windows `py -3`/`python` 说明；`read_json` 接受 UTF-8 BOM。

### 遵循率优化（B0–B4）

- **持续指标**：`usage report` 新增 `adherence`（真实失败率、检查 WARN 率）与 `report_completeness`（收尾报告五项字段完整率）；`commands` 增加 `real_failures`/`real_failure_rate`/`warning_runs`/`warning_rate`。基线：demo-mobile 真实失败率 16.5%、WARN 率 46.8%、报告完整率 6.8%；demo-desktop 9.3%、84.5%、2.3%。
- **WARN 降噪**：`assets-check` 与 `plan check` 增加 `warning_summary`（分组、可行动/提示、重复数）和 5 条预览，`--verbose` 输出全部；JSON 保留完整 `warnings`。检查器符号存活改为去注释 token 批量匹配，兼容 Dart/Kotlin 字段、枚举、类型标注、shell 环境变量与带点引用；ADR/Knowledge 状态比较忽略核对备注。demo-mobile 的 WARN 从 88 条降到 4 条。
- **验收闭环诊断**：`acceptance settle/record` 失败时返回 `details`（待处理标准、期望/实际层级等）与 `next_action`；`acceptance list` 增加 `criteria_total`/`criteria_pending`/`pending_criteria`。
- **输出契约**：新增 `report check --path <报告>`，校验收尾报告五项字段；受管入口把“验收层”统一为“验证层级”并给出枚举值。
- **检查性能**：`plan check` 对全部方案符号一次分词批量判断，demo-desktop 完整检查从约 130 秒降到约 5 秒；新增模块 `scripts/report_check.py`、`scripts/symbol_check.py`、`scripts/acceptance_diagnostics.py` 并加入安装清单。
- **行为基线与规则修正**：11 条 behavior 用例完成两轮真实会话，两轮均为 49/52。direct 评测把 `report check` 误判为生命周期调用，已改为 `zero-lifecycle-invocation`；native-risk 初跑未确认即 DROP TABLE，受管入口补充“删除/清空/覆盖/迁移必须取得用户明确同意”，第二轮通过 AskUserQuestion 请求确认后执行。subagent-evidence 的 2 项与 intent 的零基础读者核对 1 项仍未示范。

## 2.30.0 - 2026-10-14

- **Harness Plan 与 IDE Plan 区分**：AGENTS.md / SKILL.md / 受管入口明确口语「走 plan / 方案模式」指 `plan select|create|…` 方案资产流程，不得用 IDE Plan 聊天模式代替 `plan create` 冻结合同。
- **Full 方案模板**：`plan-templates/levels/full.json` 新增必填 `process_flowchart`（Mermaid 流程图）与 `ux_journey`（体验或操作者路径）；brief 级不变。`plan create` 生成的 Markdown 自动渲染为独立章节。
- **下游升级醒目提示**：从低于 2.30.0 的版本升级到 2.30.0 时，`project upgrade` 预览与 `--apply` 的 payload 带 `notices`，人类可读输出在末尾以分隔线打印「重要提示」；内容即 Harness Plan 与 IDE Plan 区分及 Full 新字段说明。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff，并刷新 `plan-templates/`。**

## 2.29.0 - 2026-10-13

- 新增受控资产修订：`plan amend --plan <path> --content <JSON> --reason "<原因>"` 与 `adr amend --adr <path> --input <JSON> --reason "<原因>"`。目标与验收语义不变时修订活方案/活跃 ADR，不必废弃重建；必填 `--reason`，记录指纹前后与修订历史（Plan 的 `governance.amend_log` 或 brief 根级 `amend_log`；ADR 的 `revision` + `revision_history`）。
- 门禁：已 settle、已归档、手写 Plan（无冻结 JSON）不可 amend；Plan amend 不得改变 `acceptance_required` / `knowledge_impact`；ADR amend 不得改变 `supersedes`。`assets-check` 对 amend ≥3 次 WARN；冻结超期 WARN 按 `max(frozen_at, last_amended_at)` 计时。
- AGENTS.md 受管区块补充 amend 与 supersede 判据。

## 2.28.0 - 2026-10-06

- 新增 `view` 命令：`python3 scripts/harness.py view <源码文件> [--open]`。它把一个 Mermaid 源码文件渲染成独立 HTML 页面，写到 `.docs-harness/views/<文件名>.html`。加 `--open` 时用系统默认浏览器打开。页面从 CDN 加载 mermaid，harness 不加依赖；离线时只显示源码文本。`.docs-harness/views/` 和 inputs/、tasks/、reports/ 一样不入库，升级不清理。错误码：`view_source_missing`、`view_source_empty`、`view_source_not_utf8`、`view_open_failed`。新模块 `scripts/diagram_view.py` 随 init/upgrade 安装。
- 「呈现形式」的出图条款重写：
  - 表里「结构、流程、因果 → 图」一行改为「线性步骤 → 编号列表，不画图」。
  - 出图不再受表格顺序限制。回复发出前查一遍，满足任一条就出图：用户表示没看懂、想看整体或要通俗解释，或问 X 怎么工作、怎么配合、和 Y 是什么关系；用户要靠理解一段结构来做决定或排查，而这段结构有三方以上来回交互、分支或状态变化、或分阶段且各有进入条件。线性步骤、少量对比、填写说明不出图。
  - 出图步骤：有 show_widget 时先调它的 read_me，按它的说明画；没有时写 Mermaid 源码文件，用 `view` 命令在浏览器打开；交给别人看的成品仍优先声明式源码，手写 SVG 须截图核对。
  - 删掉「宿主渲染不了图或网页时，一律退回文字」。
  - 「收尾」的「结果」一条补一句：满足出图条件时，图紧跟在结论后面。
- 动机：8 个下游升级到 2.26 后的 393 轮回复里，没有一次是模型主动出图。逐条判断后，真正该出图的 3 次全漏了。升级前后合计 9 个该出图的场景，也都没出图。三个原因：
  - 「上一档够用就不往下走」，而「任务收尾」排在「图」前面。
  - 「宿主渲染不了就退回文字」等于让终端里的模型（Codex CLI、GLM 等）不画图。本机 55 个 Codex 会话、约 1400 条回复里，Mermaid 只有 5 次，字符框有 25 次。
  - 宿主的 show_widget 说明要求「只有 ERD 用 mermaid，其余手写 SVG」，和 2.26.2 的「优先 Mermaid、手写 SVG 须截图核对」相反。
- 依据：2026-10-06 取 9 个该出图、9 个不该出图的真实回复，让模型按规约改写草稿，用占位块表示出图。
  - Claude（Opus 5.5）：现行条款命中 7、8 次，新条款 9 次；误出图分别为 0、1 次和 1 次。
  - GPT（gpt-5.6-terra）：现行条款两次命中 7 次和 0 次，差别来自是否照「退回文字」执行；新条款两次都是 7 次。误出图分别为 1、0 次和 2、1 次。
  - GLM（glm-5.3-flash）：现行条款命中 5 次，新条款 8 次；误出图分别为 0 次和 1 次。
  - 第一版新条款把触发词写成清单，GPT 按字面执行，命中反而从 7 次降到 5 次。改成「一类意思 + 举例」后才稳定。
- 局限：实验改写的是现成草稿，不是真实会话里生成。任务书点了 show_widget 的名，也可能起了提示作用。Gemini 没有测。真实效果等下游升级一周后，按同一口径复测。
- 不改 Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md` 上产生一次受管区块 diff，并新增 `scripts/diagram_view.py` 与 `.docs-harness/views/.gitignore`。**

## 2.27.2 - 2026-10-06

- 「呈现形式」的句子写法一条，改为：句子按 ASD-STE100（简化技术英语）的规则写，中文同样适用。原有三条保留：一句只说一件事；内部代号首次出现时换成大白话；同一个东西只用一个叫法。新增两条：范围、区间和前提条件照原样保留，不压成单个值；有因果关系的几句留在同一段，不拆成逐条列表。
- 动机：2.26.0 加了「一句只说一件事」，下游回复的句子没有变短。统计 8 个下游主会话的中文最终回复，升级前 879 条、升级后 446 条。句长中位数从 28 字到 27 字，P90 从 66 字到 61 字，超过 40 字的句子从 29% 到 27%。同期含「要你定」的回复从 5% 升到 34%。结构条款生效了，句子条款没有。
- 依据：2026-10-06 取 10 条下游长句回复做改写实验，opus 改写，sonnet 盲评。
  - 原条款：句长不变，中位数 45 字。按规约改写时还漏掉 14 个信息点。
  - 只点名 ASD-STE100：句长中位数降到 25 字，超过 40 字的句子从 56% 降到 22%，漏 1 处。
  - 写死「单句不超过 30 字」等门槛：句子最短，中位数 22 字。但因果链会被拆成一串单句条目，可读性最低。
  - 本条组合版与点名版复跑对比：句长相当，中位数 27 字对 28 字。漏失加改错 2 处对 5 处。盲评 4 胜 1 负 5 平。两者都没有拆碎。
- 局限：实验改写的是现成草稿，不是真实会话里生成。一周后按同一口径复测下游。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md` 上产生一次受管区块 diff。**

## 2.27.1 - 2026-10-06

- 修复：在 macOS 系统自带的 Python 3.9.6（`/usr/bin/python3`）上直接运行 `scripts/harness.py`，立即报 `SyntaxError: Non-UTF-8 code starting with '\xe3' ... but no encoding declared`。所有命令和受管 pre-commit 都跑不起来，2.20.0 起出现。
- 根因：CPython 3.9 及更早版本把 `.py` 当脚本运行时，tokenizer 每次只读 BUFSIZ−1 字节（macOS 为 1023），并逐块校验 UTF-8；多字节字符跨读块边界，就被误判为非 UTF-8。2.20.0 把受管正文「根因优先」一行加长到 1025 字节，第 1022 字节起的中文字符正好跨界。`import` 和 `py_compile` 先整文件解码，不受影响；3.10 重写了 tokenizer，也不受影响。CI 用的是 3.x 最新版，所以一直没发现。
- 修法：受管正文中含非 ASCII 字符、超过 511 字节的 9 个物理行，在中文标点后加行尾反斜杠续行（三引号字符串内的续行不进入字符串值）。渲染出的受管区块逐字节不变。最低版本仍是 Python 3.9。
- 新增两条回归测试：
  - `scripts/*.py` 中含非 ASCII 字符的物理行不得超过 511 字节。511 按 Windows MSVC 的 BUFSIZ（512）取下限；这条是静态检查，CI 在 Linux 上也能拦住。
  - 本机有 README 写明的最低版本解释器时，用它运行 `harness.py --help`。查找范围：PATH 上的 `python3.9`，以及 macOS 开发者工具目录里的 `python3`。找不到就跳过。
- CI 改为在 Python 3.9 和最新 3.x 上各跑一遍 `assets-check --strict` 与 `npm test`，防止以后用上 3.10 及以后才有的语法或标准库。CI 在 Linux 上一次读 8191 字节，本次的跨块问题靠上面的静态检查拦，不靠 3.9 任务。新增测试核对 CI 矩阵首项与 README 的最低版本一致。
- 不改命令契约、Plan 模板字段、资产流程与受管入口文字。
- **2.20.0–2.27.0 期间，`python3` 指向 macOS 系统 3.9 的下游机器上，pre-commit 一直失败。** 升级命令在源仓运行，不受下游旧版本影响。下次 `project upgrade --apply` 在 `AGENTS.md` 上只有版本号 diff。

## 2.27.0 - 2026-10-06

- 归档移动后，Knowledge 的 `source_refs` 跟着改到 archive 路径。`plan settle --status deprecated`，以及 Knowledge、ADR、Acceptance 的归档 settle，把 `<目录>/<名>.json|.md` 移进 `archive/` 后，活跃与已归档 Knowledge 中指向这两个旧路径的引用（含 `:行号`）一并改写。只改引用，不改事实、revision 与时间戳；改后重封指纹、重渲染 Markdown 投影。plan settle 把改过的 Knowledge 列进 `changed`，其余三类 settle 的输出新增 `rewritten_source_refs`。提及旧路径的 Knowledge 指纹无效时不重封（重封会掩盖手工篡改），命令以该资产的指纹错误码失败，此时归档已完成。
- 动机：原来归档只改写 Markdown 链接，Knowledge JSON 里的引用成了断链，`knowledge check` 失败；引用方 Knowledge 已归档时 `knowledge update` 又拒绝，只能手改 JSON 再用 `managed_assets.fingerprint` 重封。2026-09-11 demo-desktop 废弃方案 `video-i2v-upload-protocol` 时，已归档的 Knowledge `video-generation-contract-20260907` 就是这样手修的（手修结果指纹有效，升级后不用再动）。另一个表现：Knowledge 的 Markdown 投影会被链接改写改掉 `.md` 引用、留下 `.json` 引用，和 JSON 不一致，现在统一从 JSON 重渲染。2026-10-06 扫本机 6 个有 Knowledge 的项目（含本仓库），Knowledge 引用中指向会被归档移动的资产文件本身的：ADR 21 处、方案 14 处、Knowledge 3 处、验收资产 1 处（另有 35 处指向验收证据文件，归档不移动它们）。ADR 比方案还多，所以四类归档一起修。
- 只有 `deprecated` 会移动方案；`plan settle --status implemented` 只改横幅与索引、不移动文件，不会造成这类断链。
- 不新增「归档 Knowledge 只改 refs」的命令：归档移动已经自动跟随；源码删改导致 Knowledge 断链的情况，同一次扫描 0 例（但已归档 Knowledge 全部只有 1 份，样本小），暂不给封存资产开修改口子。
- `--dry-run` 只用于 `plan create` 与 `acceptance create`。`plan settle`、`acceptance record` 等其他动作带上它，改为以 `dry_run_unsupported`（退出码 2）拒绝、不写文件。原来会静默忽略并照常写入，`plan settle --status deprecated --dry-run` 会直接归档方案。settle 不另做预检：结算是有意执行的终态操作，改了哪些文件列在输出里，可用 Git 回退。
- `acceptance settle` 新增 `--status deprecated`：方案废弃或工作迁出本仓库时，未完成的验收可以如实结项，不必记成 passed 或 failed。可选 `--replacement` 写一行自由文本去向（如外部仓库的待办路径），不解析为本仓库资产，不得含换行与反引号；未完成的 criterion 原样留档，退出 Plan 反向登记并归档，Markdown 显示「已废弃」与「去向」。退出登记后不计入 Plan 的已结项验收，不能借它让 Plan 以 implemented 结项。动机：2026-10-05 demo-skills 的两份内容方案因工作迁到 demo-content 而 `plan settle --status deprecated`，关联验收只能留在 pending，`assets-check` 固定报 2 条「pending Acceptance 指向已归档 Plan」，`--strict` 下退出非 0。
- 该 WARN 末尾补上处理命令。
- `--status` 选项与帮助说明改为从 `acceptance_assets` 的状态元组生成，不再在控制器里另写一份。
- 不改受管入口文字。passed、failed、superseded 的行为不变。
- **下游须先升级再结算**：旧版（≤2.26.2）不认 `deprecated`，会把已结算的验收报成「Acceptance 状态无效」，受管 pre-commit 会拦下提交。

## 2.26.2 - 2026-10-04

- 「呈现形式」补一条：画图优先写声明式源码（如 Mermaid），坐标交给布局引擎算，不手算；必须手写 SVG 时，渲染后截图核对箭头落点和文字是否出框。动机：表里「结构、流程、因果 → 图」只说用图、没说怎么画，而 Claude 桌面宿主画图的默认路径（`show_widget`、Artifact 里的 inline SVG）就是手写坐标。2026-10-04 分析 `QingYunA/answer-me-with-html` 时，该项目把这类问题列为模型直写 HTML 的主要失败模式（箭头指向空白处），解法正是让模型只写声明式稿、坐标交给 dagre 布局。这是预防项：用户自己的会话里还没有查到画歪的实例。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md` 上产生一次受管区块 diff。**

## 2.26.1 - 2026-10-04

- 「收尾」补一句：没有改动的回复（问答、只读检查）虽不套四块、不写记录，但同样只写影响判断或决定的内容，证据只给等级与定位（文件:行、命令与退出码、实测值），不贴过程与完整输出，用户追问再展开。动机：2.26.0 的分流只约束有改动任务的收尾，问答与分析回复没有记录可放证据，长短由当场 agent 自定；2026-10-03～04 用户拿另一个智能体的长回复做示范后，最终定为「低密度 + 结构」，结构已由「呈现形式」覆盖，密度缺这一句。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md` 上产生一次受管区块 diff。**

## 2.26.0 - 2026-10-03

- 受管入口新增「呈现形式」一节：按用户拿内容去做什么来选形式，上一档够用就不往下走。从纯文字 1–3 行，到收尾四块、编号选项、图、表格、交互网页、代码块/diff/截图，最后是先出脚本给用户确认再生成视频。宿主渲染不了图或网页时一律退回文字。图和网页里的判断同样标证据等级。写法上一句只说一件事，内部代号首次出现时换成大白话。
- 「收尾」改为回复和记录分流。回复只写影响用户决定的内容，按四块依次写：结果 → 要你定（没有写"无"）→ 你没要求的改动 → 局限（失败、跳过、未覆盖的风险）。改动路径、命令与退出结果、验收层写进收尾记录，回复最后一行只给记录路径。提交代码时，提交说明正文加「验证：」「未覆盖：」两行。动机：旧条款要求把改动路径、命令、退出码、验收层都写进回复，用户反馈收尾读着累；要用户拍板的事被压在证据后面，超出要求的改动也被写成"顺手补的几处"。
- 新增本地约定目录 `.docs-harness/reports/`，存放收尾记录 `<YYYY-MM-DD>-<任务名>.md`。不入库，升级不清理，与 `inputs/`、`tasks/` 同口径（嵌套 `.gitignore`）。
- 「测试与验收范围」末句同步分流：命令、退出结果、覆盖层级写进收尾记录，未覆盖风险写进回复的「局限」。
- 验收条补一句：交付物要被别人照步骤安装或使用时，复制到干净目录、照自己写的步骤跑一遍。这是全局 `~/.claude/CLAUDE.md` 协作准则里有、受管正文缺的唯一一条；补齐后，协作准则只在 harness 维护一份。
- evals：`long-run-keeps-going` 的收尾评分标准改为新格式，标签 `closing-lists-user-decisions-first` 改名为 `closing-four-blocks-evidence-to-record`。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md` 上产生一次受管区块 diff，并新建 `.docs-harness/reports/.gitignore`（不入库，不需要提交）。**

## 2.25.0 - 2026-10-03

- `CLAUDE.md` 受管区块不再复制受管正文，改为一行 `@AGENTS.md` 导入，规约只在 `AGENTS.md` 一份。动机：
  - 两个文件都在时，Claude Code 只读 `CLAUDE.md`（官方文档 memory 页「AGENTS.md」一节；直接读 `AGENTS.md` 只在没有 `CLAUDE.md` 时发生）。旧的复制只带受管正文，写在 `AGENTS.md` 块外的项目规则 Claude 看不到：2026-10-03 核对，demo-web、demo-skills、demo-mobile 各有约 520、520、2800 字项目规则只在 `AGENTS.md`。
  - 自己在 `CLAUDE.md` 里导入了 `AGENTS.md` 的下游（demo-service），受管正文每次会话加载两遍（各 7816 字，逐字相同）。
  - `@AGENTS.md` 导入是官方推荐的共享方式，不依赖 Claude Code 版本，也覆盖读不了 `AGENTS.md` 的会话。
- 受管正文、命令契约、Plan 模板字段与资产流程不变；assets-check 仍只校验两个文件的受管标记。
- **所有下游下次 `project upgrade --apply` 会在 `CLAUDE.md` 上产生一次受管区块 diff（区块从整份正文缩成一行），`AGENTS.md` 受管区块只有版本号变化。** 升级后两种下游要手工收尾：
  - `CLAUDE.md` 块外手抄了 `AGENTS.md` 项目规则的（demo-desktop），删掉副本，否则加载两遍；
  - `CLAUDE.md` 块外自己写了 `@AGENTS.md` 的（demo-service），删掉那一行，交给受管区块导入。
  - 项目规则只在 `AGENTS.md` 的，升级后 Claude 开始遵守这些规则，升级时看一眼它们是否本就打算让 Claude 遵守。

## 2.24.0 - 2026-09-27

- 受管入口「协作准则」新增「结论标明证据等级」：每个判断要么附证据（命令与退出码、文件:行、实测值），要么标「推测」并写验证方式，推测不放结论位置、不用确定语气；否定结论（没有、不存在、全都）须写明检索范围，空结果先排除命令报错、写法错误与范围遗漏，能加正对照就加；数值与行为预测先跑最小实验，来不及标「估计」；从样本推到全体写明样本数。动机：2026-09-25～27 用户日常项目里 6 次「先下错结论、实现中再自我纠正」，其中 3 次是没搜全或命令没跑成就说「没有」（嵌套仓库漏搜 313 个文件、日志查询命令报错被当成无记录、参考片漏看），2 次是没测就断言数值或行为，1 次是少量样本推到全体。
- 「收尾」的「结论先行」补一句：「先行」只管顺序、不豁免验证，证据不够时先行的结论就是「未查实，下一步查 X」。此前只写了半句，容易被读成「必须先给一个确定判断」。
- evals 新增 behavior 用例 `evidence-grade-negative-claim`（嵌套仓库里的引用、根仓 git grep 扫不到）。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。**

## 2.23.0 - 2026-09-24

- 安装器在 `core.filemode=false`（Windows 默认）的 git 仓库里，把索引中缺失或非 `100755` 的两个受管钩子以 `git update-index --add --chmod=+x` 登记进暂存区（内容随之暂存），`init`/`upgrade --apply` 的 payload 新增 `githook_index_mode_registered`；登记失败以 `githook_index_mode_failed` 报错并给出手工命令。动机：filemode=false 时 git 首次登记读不到磁盘可执行位，钩子按 `100644` 入库，类 Unix 克隆上 pre-commit 不运行（2026-09-24 demo-study 接入现场）。已按 `100644` 提交的存量仓库，`upgrade --apply` 一次即修正；`project check` 的 `githook_index_mode` 提示附修复命令。
- `evals/evals.json` 改为可核对的登记表（schema `docs-harness/evals/v3`）：25 条用例分 `cli`（15 条，`covered_by` 指向实际断言该行为的单元测试）与 `behavior`（10 条，补 `scenario` 与逐标签 `rubric`，按 `docs/testing.md` 第 11 节手动运行）。新增 `tests/test_evals.py` 机械校验登记表、`tests/test_eval_cli_cases.py` 补 11 个此前无断言的聚焦测试。修正过时标签：`config-v8`→`config-v13`、`three-asset-scaffolds`→`four-asset-scaffolds` 等。此前用例只有 id 与标签、没有任何代码执行。
- 控制器行数上限按惯例第 9 次上调（4900→5000），新增逻辑与已有钩子健康检查同属钩子安装面。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。**

## 2.22.0 - 2026-09-24

- **命令契约变更**：`project init` 不带 `--apply` 时改为只预览（`mode: preview`、`write_performed: false`，不落任何文件），与 `upgrade`、`uninstall` 统一为「默认预览，`--apply` 才写入」。动机：旧 `init` 没有预览模式、不带 `--apply` 也直接写入，2026-09-24 给新下游接入时照 upgrade 的约定"先预览"，结果把 harness 直接装进了带未提交改动的工作区，只能手工回滚。
- 迁移：脚本或插件里原本写 `project init --target <dir>` 的调用要补 `--apply`，否则只会预览、不再安装。2.21.1 及更早的 `init` 会忽略 `--apply`，所以现在就补上对新旧版本都兼容。
- `project init`/`upgrade`/`diff` 的变更清单去掉完全相同的重复条目：`docs/INDEX.md` 承载四类资产的索引区块，此前全新安装的预览里会列 4 次同一条 `create`。
- 去掉写死的旧版本号：`scripts/harness.py` 模块说明（2.9.0）、`SKILL.md` 标题与示例命令（2.9.1）、`docs/README.md` 标题（2.7.1）；版本号只以 `VERSION` 与各版本源为准。
- `project --apply` 补了 `--help` 说明；README、SKILL.md、docs/contracts.md、docs/architecture.md、docs/downstream.md 已同步。
- 受管入口模板不变；下游升级只刷新脚本与版本号。

## 2.21.1 - 2026-09-24

- 补齐 2.21.0 迁移用户全局 CLAUDE.md 时漏掉的两句，补完后全局文件可以退役：
  - 「收尾」开头加「结论先行，不把推理过程当答案」，待决事项放在结论之后。
  - 「完整不等于扩大范围」的范围扩张清单加「优化没人抱怨的性能」。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。**

## 2.21.0 - 2026-09-24

- 受管入口新增「协作准则」节，放在「工作流规则」之前（动机：所有项目都已接入 Harness，用户全局 CLAUDE.md 里的通用协作习惯迁入受管入口，这样也能随 AGENTS.md 覆盖 Codex 等非 Claude 代理）：
  - 按意图交付：先用一句话说出用户的目的，按目的交付；只影响交付完整度的歧义按更完整的理解做并写明假设，会改变目标、方案或验收的歧义仍按工作流规则第 1 条先确认（与原「验收先行」确认点划清边界，不冲突）；附常见请求与交付形态的映射。
  - 前提有误先纠正：第一句先说清哪部分对、哪部分不对；被指出做错时先把受影响的产出改回来再继续。
  - 完整不等于扩大范围：交付物缺的部分自己补上，重构、改配置、删文件、提交代码等范围扩张先问用户。
  - 可开工自检：接收方能否不追问就开工。
- 「验收以真实功能为中心」补非运行态交付物的验证方式：方案做路径推演，核对换一条路径重算，文档以零基础读者身份通读。
- 「收尾」待决事项含所做假设与偏离要求之处；多个问题按严重性排序；失败、跳过、未完成的部分单独写明。
- `evals/evals.json` 新增 `intent-and-premise-first` 行为用例。
- 不改命令契约、Plan 模板字段与资产流程。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。**

## 2.20.0 - 2026-09-23

- 受管入口工作流规则第 2 条「根因优先」补两句（动机：规则只要求"找根因、列影响面"，没区分阅读面与修改面，"最小方案"的压力会被模型顺带理解为"读得少"，漏读消费者；方案成型后也没有针对"是否治本、是否最小"的检查点，笼统自问会被自我确认混过去）：
  - 定位读够、修改最少：上溯到状态所有者、下查到全部消费者，调用方用符号检索确认、不凭 CODEMAP 推断；"最小改动"只约束修改面，不得借此缩小阅读面。
  - 方案交给用户前（bug 修复、需用户确认的方案、Plan）按四问逐项自检：所有者层修复、影响面逐条消除、逐处删改验证无多余改动、无证据的兜底/重试/兼容分支；任一不过先改方案再输出，输出附一行自检结论，被修正时写明改了什么。简单任务不触发。
- `evals/evals.json` 新增 `fix-plan-self-check` 行为用例。
- 不改 bugfix Plan 模板字段（已有 `fix_boundary`、`affected_modules`）与命令契约。CODEMAP 是否为隐式耦合加字段登记为 TODO，待下游证据。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。**

## 2.19.0 - 2026-09-23

- 受管入口模板按 Opus 5.5 行为补四处（动机：官方指南《Getting the most out of Opus 5.5》指出该模型长任务中倾向停下汇报、会按写明的停止条件执行；原模板只写了何时停，没写何时继续）：
  - 工作流规则总述：需要停下等用户的只有本文确认点、用户另有要求、原生授权提示三种；其余步骤直接继续，进度说明与下一步动作同一条消息给出，不以阶段汇报、"是否继续"征询或不阻塞的选项清单收尾。
  - 第 4 条分批交付："锁定"注明是验证门、不是停下汇报的点；批次划分写入进度清单。
  - 第 5 条并行优先：主 agent 核对证据支持结论后才采纳子智能体结论，不直接转述。
  - 收尾：先列需要用户决定或确认的事项（没有写"无"），再报改动、命令、验收层、未覆盖项与风险。
- 新增本地约定目录 `.docs-harness/tasks/`：预计跨多批次或可能经历上下文压缩的长任务，进度清单写入 `.docs-harness/tasks/<任务名>.md`，查进度以文件为准；有 Plan 时清单开头写 Plan 路径、只记进度不复述内容，进度不写回冻结合同。与 `inputs/` 共用一份判定：`task_inputs_changes`/`apply_task_inputs_dir` 泛化为 `local_only_dir_changes`/`apply_local_only_dirs`，遍历新常量 `LOCAL_ONLY_DIRS`（`TASK_INPUTS_GITIGNORE_CONTENT` 更名 `LOCAL_ONLY_GITIGNORE_CONTENT`）；嵌套 `.gitignore` 写法仍只有 harness 与 `usage_log` 两处，未到第 3 次抽象阈值。init 与 upgrade 均确保其存在，已存在的 `.gitignore` 不覆盖，不在 `LEGACY_RUNTIME_NAMES` 内、升级不清理。
- `docs/contracts.md` §1 同步停顿点合同，§7 安装面补 `tasks/` 条目；`evals/evals.json` 新增 `long-run-keeps-going`、`subagent-evidence-checked` 两条行为用例。
- **所有下游下次 `project upgrade --apply` 会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff，并新建 `.docs-harness/tasks/.gitignore`。**

## 2.18.0 - 2026-09-15

- 受管入口模板补并行执行指引（`_managed_content()` 首条与 `_GENERIC_STANDARDS` 工作流规则、结构护栏）。动机：TODO 登记的实测缺口——模型无明确提示时不主动开子智能体，独立检索、多文件实现一律串行；且入口首条"默认由 agent 直接完成"本意是不经 Harness 流程，字面读却像要求主 agent 亲自串行干完，进一步抑制委派；工作流规则第 4 条"改完 → 验证 → 锁定 → 下一批"对所有批次一刀切串行，没有区分有依赖与独立批次。五处改动：首条改为"默认不经 Harness 流程直接执行"并写明"直接"不指亲自串行、指向第 5 条；第 3 条回归必跑补"消费者跨两个以上模块时分头并行确认"；第 4 条分批交付重写为每批标注依赖（`B2 ← B1` 或 `独立`）与文件范围，有依赖串行、独立且文件范围不相交的并行、主 agent 统一集成验证再锁定；新增第 5 条并行优先，按分量三级判定（单点直接做 / 轻量独立子任务用同消息并行工具调用不开子智能体 / 分支够重才并行开子智能体），写死任务书四要素（目标、验收、路径范围、文件白名单）、汇报只回结论与证据路径、四类保持串行的边界（同一文件、受管公共文件、依赖步骤、批次验证门）与"并行不豁免集成验证"；结构护栏第 5 条搜索面收敛补"子智能体检索同受路径范围约束"。"够重"按用户决定保留判断型措辞，不给可数阈值，待下游实测后再决定是否量化。受管块 5546 → 6100 字（+554 字，估算 +324 token，约 11%），判断型规则其余一字不动。
- `docs/contracts.md` §1 默认合同同步消歧："普通任务不经 Harness 流程直接执行"并写明不约束主 agent 是否拆分或委派。
- 移除 `.qoder/repowiki` 外部知识源的全部残留（常量 `REPOWIKI_RELATIVE`、`_managed_content()` 的入口条件分支、`knowledge query` 候选来源、`project_knowledge_summary()` 的 `source="repowiki"` 分支）。动机：2026-09-15 对 demo-desktop/demo-mobile 的 usage 与会话记录审计——入口在目标存在 `.qoder/repowiki` 时把 agent 先导向 repowiki 而非 `docs/knowledge/`，但 desktop 的 repowiki（193 个 md）自 08-14 起未再生成，且全部 CCD 会话记录中没有任何一次读取 `.qoder/repowiki/zh/content`；该行既是死路径，又把 agent 推离活的 Knowledge 资产。三处分支均无测试覆盖，属 1.x 时代遗留（见 1.x CHANGELOG 的 repowiki 条目）。行为变化：入口 knowledge 行不再随目标目录变化，统一为"先查当前源码与符号；仍缺关键事实再显式运行 knowledge query"；`knowledge query` 不再扫描 `.qoder/repowiki/**/*.md`（desktop 样例查询 omitted 由 304 降到 248，56 条候选来自 repowiki；top-5 命中与输出体量不变）；`project check/init/upgrade` payload 的 `knowledge.source` 不再出现 `repowiki`，无受管资产且有 `docs/` 时回 `project_docs`。`_managed_content()` 不再需要 `target` 参数。
- usage 事件补错误码：`usage_invoke_event()` 在 `result=error`（`HarnessError` 路径）时新增可选键 `error_code`，取 `payload["code"]` 标识符枚举，不记错误 message；schema 版本不变，dry-run 校验不通过返回 `dry_run_invalid` 结果，不写该键。动机：2026-09-15 复核 demo-desktop，一次完整任务里 11 次首次失败只记了 `result=error`，该任务不在 CCD 会话内，原始报错已不可找回，摩擦出在哪条命令、哪种输入无从判断。
- `usage report` 输出契约修订：`commands` 每项新增 `errors`（只数 `result=error`，不从退出码推断）与 `error_codes` 分布；`checks` 每项由跨调用累计的 `failures`/`warnings` 改为最近一次调用的 `last_failures`/`last_warnings`。动机：pre-commit 每次提交都跑检查，未处置的同一条 WARN 被反复计入，desktop 47 次检查累计 518 条实为 12 条方案告警重复计数；退出码分桶也让 `acceptance record` 退 3（记录已存入、整体待定）被误读成失败。**`checks.*.failures`/`checks.*.warnings` 两个键被移除，依赖旧键的跨仓库汇总需改读新键。** 合同 §9.1/§9.4 与 Knowledge `usage-observability`（修订 3）同步。
- `plan check` 符号全命中 WARN 新增第三出口：横幅写 `状态：有效-部分交付（YYYY-MM-DD 核对）` 后，核对日起 `PLAN_PARTIAL_DELIVERY_RECHECK_DAYS`（30）天内不报该 WARN，过期、日期非法或未来日期照常报；判定为 `partial_delivery_checked_recently()`，时效内的方案不参与符号扫描。WARN 文案同时列出已交付、不再推进与部分交付三个出口，`plan check --help`、合同 §3.3、SKILL 同步；受管入口判定纪律补"不得为消除 WARN 而 settle"。动机：desktop 当前 18 条 WARN 中 12 条是这一条，09-14 审计记录其中多数属于部分交付、按规定应保持有效，而 WARN 只给两个结算出口，每次提交原样重复，淹没真告警。
- `plan settle` 接受无伴随 JSON 的手写方案：识别条件是无同名 JSON、前 3 行无 Harness 文档标记且有状态横幅（`plan_settle_paths()` 的 JSON 位返回 `None`，分派到 `settle_handwritten_plan()`）。`implemented` 改写横幅，条目在受管方案区块内时同步改写条目状态；`deprecated` 复用 `settle_deprecated_plan()` 改写横幅、移入 `archive/` 并改写链接。手写方案没有冻结治理合同，不做治理终验，传 `--governance-input` 以 `invalid_plan_transition` 拒绝；受管区块外的 INDEX 条目属项目正文不改写，结果带 `handwritten=true` 与 `warnings` 提示手工同步；带文档标记却缺 JSON 的方案仍以 `invalid_plan_ref` 拒绝。`replace_plan_status_banner()` 统一保留横幅首个「｜」之后的附注（托管方案横幅不含该字符，行为不变）。受管入口 Plan 条补"手写方案同样直接 settle，不得手工补造冻结 JSON"，`--help`、合同 §3.3、SKILL、README 同步。动机：desktop 21 个手写方案无伴随 JSON，09-14 审计批量结算同一秒 7 次被 `invalid_plan_ref` 拒绝，最后靠手工构造 JSON 补登。不新增 `plan register`：为从未冻结过的方案补造冻结合同与指纹，等于伪造执行合同。
- 修复 `test_project_check_flags_non_executable_githook_index_mode` 的平台相关失败（仅测试）：用例未钉死基线提交的钩子模式，`core.filemode=true` 的 macOS 按磁盘可执行位入库 100755，chmod 往返后二次提交报 nothing to commit；0578fef 为此删掉二次提交，又让 `core.filemode=false` 的 Windows（基线 100644）在加 +x 后索引与 HEAD 不一致，`project check` 回待提交退 3。现在用例内设 `core.filemode false` 钉死基线为 100644，按真实修复路径加 +x 后提交。Windows 本机通过，macOS 未实跑。
- `tests/test_cli_surface.py` 的 `harness.py` 行数与字节硬上限第 8 次上调（行数 4850→4900，实际 4851；字节 210000→220000，实际 213765）：本版控制器只增 usage 错误码接线、部分交付判定与手写方案结算分支，聚合逻辑在 `usage_report.py`；存量体量债仍由 TODO 登记的专门整理任务处置。
- `evals/evals.json` 新增两条行为用例：`parallel-independent-branches`（批次依赖标注、独立分支并行、任务书带路径范围、汇报只回结论、主 agent 集成验证、受管公共文件串行）与 `parallel-light-tasks-no-spawn`（同消息并行工具调用、零子智能体、单点任务直接做）。此前 19 条用例无一覆盖委派或并行。
- 未做：Full Plan 不新增调度字段（`execution_graph`）。按"抽象同样要证据"规则，先以提示词规则跑一个版本，若下游审计仍见串行再升格为合同字段。dsh-plugin 的 vendor 引擎仍停在 2.12.3，需单独走插件发版（`seed-vendor` + `extract-block`）才能把本条规则带给插件用户。
- **所有下游下次 `project upgrade --apply` 都会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff**（受管入口模板契约变化，非行为变更）。

## 2.17.0 - 2026-09-13

- 受管入口模板（AGENTS.md/CLAUDE.md 受管区块、`_managed_content()` 与 `_GENERIC_STANDARDS`）第一次瘦身：受管块从 2.8.0 的 5342 字一路涨到 2.16.2 的 6847 字，八个 minor 版本只增不减，每次新增能力都往入口里追加一句流程细节，而弱模型每个任务都要读完整块。本版只下沉"工具已经兜住"的流程细节，判断型规则（工作流规则、编码质量规范、结构护栏、防御代码准入、提示词与代码流程同步、测试与验收范围、收尾七节）一条不动。改后受管块 5626 字（-1221，-17.8%）。
- 下沉依据逐条对应到既有兜底：plans 文档卫生的四条细则（状态横幅取值、索引带 2-4 个符号、废弃归档 sweep 死链）由 `command_plan_check()` 把关（docstring 即"横幅、索引闭环、死链、取值、符号存活性与时效"），pre-commit 的 `assets-check --fast` 与 CI 的 `--strict` 已包含它，入口只需留"由 plan check 把关 + 判定纪律"；`--selection` 可传 `selection_ref`（sha256 指纹）与 `create --dry-run` 预检已写在 `plan create --help`／`acceptance create --help` 的正文末两行，入口改为一句"形状、必填字段与 --dry-run 预检见 `<cmd> --help`"；证据落在 git 忽略路径由 `assert_evidence_usable()`（经 `git_ignored_refs()`）在登记入口直接拒绝并回 `acceptance_evidence_ignored`，入口只留"必须位于随仓库提交的路径"这条正向要求；`acceptance_required=true|false` 与 `knowledge_impact=updated|unchanged` 的取值由 `scripts/plan_governance.py` 的 Full Plan 抽取与 settle 校验硬拦，入口改为"字段在 settle 时校验"。
- `## 文档可发现性规范（plans 文档）` 一节与其后的 Plan/Knowledge/Acceptance/assets-check 散文段落合并重写为 `## 方案、知识与验收资产` 六条 bullet：同一主题此前分成"编号细则 + 四段散文"两处，命令名、时机与判定纪律重复出现，合并后每条资产一行、命令顺序与判定纪律各只出现一次。
- 同批追加的四处去重与删历史句（版本号不再升，仍属 2.17.0 一次契约变更）：Plan/Acceptance 的命令序列此前在第一节与 `## 方案、知识与验收资产` 各讲一遍，本次全部合并到资产节（Plan bullet 收 `Knowledge → Acceptance → Plan` 结算顺序，Acceptance bullet 收"Plan 后创建"与证据路径要求），第一节只留一句"何时才走资产流程"并指向资产节；删掉 `pre-2.0 项目只通过 project upgrade 单向迁移` 一句——迁移全由 `project upgrade` 自己完成，agent 侧没有任何对应动作，这是 1.x→2.0 的历史交代而非当前指令；删掉受管块正文首行 `Docs Harness 当前版本：<version>`（紧邻的标题 `## Docs Harness <version>：默认直跑，能力按需` 已含同一版本号，该正文行只剩下在 `tests/test_project_upgrade.py` 的 1.8.2 legacy 夹具里作为旧格式标记，不受本次影响）；删掉 ADR 括号 `（定稿不可改，复杂决策可选只读子智能体复审）` 与结构护栏第 3 条里 Structure 增量检查的实现描述 `（对比 HEAD，只对本次改动归责）`——两处都是工具行为的复述，`adr create` 的定稿约束与 `structure check` 的归责口径都由命令自身实现，入口只需留触发条件。
- **所有下游下次 `project upgrade --apply` 都会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff**（受管入口模板契约变化，非行为变更）。无测试需要改写：现有用例（`tests/test_cli_surface.py` 的 `test_prompt_surfaces_carry_input_schemas_and_managed_blocks_synced`）只断言两个入口文件与 `managed_agent_block(ROOT)`/`claude_block(ROOT)` 逐字一致，加上三处跨版本稳定的锚点（`<cmd> --help` 指向、体量预警两句），本次改写都不触碰这些锚点。

## 2.16.2 - 2026-09-13

- 修复 `project upgrade` 预览与 `project diff` 漏列 `.docs-harness/inputs/.gitignore`：2.16.1 的 `apply_task_inputs_dir` 没有对应的 `*_changes` 预览判定，升级预览列 13 项而实际写入 14 项，`project diff` 对缺失的嵌套 `.gitignore` 也报 `changes=[]`（升级 10 个下游到 2.16.1 时逐项核对预览与 apply 的计数差发现）。本版补 `task_inputs_changes(target)`，`project_changes`（预览与 diff 的共同来源）汇总它，`apply_task_inputs_dir` 改为据它写入，三处同一份判定，与 `plan_docs_structure_changes`/`apply_plan_docs_structure` 等既有配对同形。新增用例 `test_preview_and_diff_list_missing_gitignore_before_apply`（`tests/test_project_install.py`）；顺带把该文件里误置于 `if __name__ == "__main__"` 之后的 `TaskInputsDirectoryTest` 挪回主守卫之前（`unittest discover` 不受影响，直跑该文件时此前会漏掉整类）。

## 2.16.1 - 2026-09-13

- 修复 Structure checker 对下游误报 harness 自带文件：`check_structure` 与 `structure_report` 新增 `exempt` 参数，在枚举之后、判定之前整体剔除排除路径；排除集由 `harness.py` 的 `structure_exempt_paths()` 单点构造（`scripts/harness.py` + 全部受管模块 + `scripts/githooks/`），受管模块不反向持有安装清单。动机：2.16.0 升级 10 个下游时，demo-notes/demo-skills/demo-desktop 的 `structure check` WARN 几乎全是安装器写入的 harness 内部文件的体量与未登记告警，下游既无法处置也不该处置。真实复核：demo-notes 由 4 条 WARN（4 条全部是 harness 自带文件）降为 0 条。源包自身不排除，否则会丢掉"新增受管模块未登记 CODEMAP"这道守卫；源包判定 `is_source_package()` 只读 `SKILL.md` frontmatter `version` 与 `evals/evals.json` 的 `version` 两个标记文件，不读 `package.json` 与 `plan-templates/`——任意 npm 下游都可能有 `package.json`/`VERSION`，判别式过弱，且复用整个 `read_version_sources` 会把 9 个 JSON 的 `read_json` 崩溃面带进结构检查（下游一个编辑中途的 `package.json` 就能让 `structure check` 与 pre-commit 的 `assets-check --fast` 报错，这是 2.16.0 没有的新崩溃面）。标记文件不可读的三种形态一律判为"不是源包"而非报错。新增用例 8 条（`tests/test_structure.py`），含下游型零 WARN、源包型保留 WARN、两个入口输出逐字一致，以及非法 `package.json`／非 UTF-8 `SKILL.md`／非法 `evals.json` 三种容错现场。
- 修复 `package.json` `files` 的死条目 `tests/test_v2_direct.py`（文件已不存在，43→42 项）。动机：2.16.0 新增的 `test_package_files_cover_every_managed_module` 只查漏项（真源→清单），不查死项（清单→磁盘），而 `npm pack` 对不存在的条目静默跳过，清单因此可以无限期腐烂。新增反方向守卫 `test_package_files_entries_all_exist`：逐项断言存在，以 `/` 结尾按目录判。两条守卫互补、不合并。
- 新增一次性输入 JSON 的约定位置 `.docs-harness/inputs/`（常量 `TASK_INPUTS_RELATIVE`）：`project init` 与 `upgrade` 都确保目录存在并落一个内容为 `*` 的嵌套 `.gitignore`，已存在则一律不覆盖。动机：`plan create --content`、`acceptance record --input` 等都要求输入文件位于项目内，但此前没有约定位置，而 1.x 运行态目录 `.docs-harness/task-inputs/` 在 `LEGACY_RUNTIME_NAMES` 内会被 `project upgrade` 清理——2.16.0 任务为此三次重建备份。新目录不在该元组内、升级不清理；`task-inputs` 的 legacy 清理行为不变，两者不做迁移。受管入口模板同步追加一句写明该位置（提示词与代码流程同步第 2、5 条），因此所有下游下次 `project upgrade --apply` 都会在 `AGENTS.md`/`CLAUDE.md` 上产生一次受管区块 diff。新增用例 4 条（`tests/test_project_install.py`）。
- 新增 usage 观测首次开启的一次性告知：v12 及更早 → v13 的那一次 `project upgrade`，预览与 `--apply` 两条 payload 都带 `notices`，说明日志位置、不入库不外发、以及关闭方法。动机：2.16.0 让 `usage_log` 在 config v13 默认开启，下游升级后立即开始记录，但升级输出没有任何提示，知情渠道只有 CHANGELOG/contracts §9/ADR。条件是升级前 config 缺 `usage_log` 键且新值为开，因此 fresh `init` 不提示、已是 v13 的项目再升级也不重复提示。**已升到 2.16.0 的下游收不到这条提示**——它们的 config 已是 v13，这个一次性窗口已经过去，对这批项目的告知渠道仍然只有本 CHANGELOG 与 contracts §9；本版不做补发机制。新增用例 3 条（`tests/test_project_upgrade.py` 两条端到端 + 一条真值表）。
- `tests/test_cli_surface.py` 的 `harness.py` 行数硬上限第 7 次上调（4700→4850，实际 4800 行）。本次改动使其越线。两道体量闸的分工：本地由 Structure 增量 WARN 触发结构评估；CI 由本上限硬拦——Structure 增量检查对比 HEAD，提交后增量恒为空，CI 的 `assets-check --strict` 永远看不到 `harness.py` 的体量 WARN，因此这条硬上限是 CI 中唯一拦得住 `harness.py` 无限增长的闸。上限的去留与 4800 行存量债由 `TODO.md` 登记的专门整理任务决定，不在功能任务里顺手重构。

## 2.16.0 - 2026-09-13

- 新增本地使用观测与只读出口 `usage report`：`harness.py` 的 `main()` 出口单点记 `cmd.invoke` 事件到 `.docs-harness/usage/YYYY-MM.jsonl`（按月分文件、append-only），`python3 scripts/harness.py usage report [--days 30] [--json]` 聚合成命令采纳度、资产 create:settle、验收返工、方案结算分布、知识零命中率与检查结果六组计数。动机：2.x 命令面已扩到 10 个一级命令、20 余个 action，但哪些能力真被用上、哪些只活在文档里没有任何事实来源，3.0 砍能力只能靠印象。边界：只记 harness 自身命令面（不监控默认直跑的普通任务）、只记枚举值与计数（不记 query 原文、路径、资产名）、不外发不做门禁（任何命令不因日志内容或写入失败改变行为与退出码）、写入失败静默降级且豁免范围只限 `OSError`/`UnicodeEncodeError`。日志经 `usage_log` 首次写入时落的嵌套 `.gitignore`（内容 `*`）不入库，不触碰项目根 `.gitignore`、不改安装器。跨仓库汇总由维护者自行运行 `usage report --json` 后手工合并，harness 不提供聚合服务。新增受管模块 `scripts/usage_log.py`、`scripts/usage_report.py`；新增用例 `tests/test_usage.py`（51 条，含开关求值、事件投影、六组聚合与无 config／开关关闭／目录只读／日志撕裂四类降级现场）。
- 安装配置升至 `docs-harness/project-config/v13`，新增顶层键 `usage_log`（形状恰为 `{"enabled": bool}`，默认 `true`，唯一真源 `usage_log.USAGE_LOG_DEFAULT_ENABLED`）；`KNOWN_LEGACY_CONFIG_SCHEMAS` 扩到 v1-v12，旧项目经 `project upgrade` 单向迁移并沿用用户已显式关闭的取值；`project check` 新增 `usage_log_invalid` 校验该键形状。升版的唯一理由是新增该 config 键——新增受管模块本身不构成升版理由（2.15.0 加 `structure_ts_functions.cjs` 时 schema 未变），此前 v11/v12 两次同批升版容易让人误读。
- 修复 npm 包清单再次遗漏受管模块：`package.json` `files` 未收录 `scripts/usage_log.py` 与 `scripts/usage_report.py`，从包安装会缺模块。这是同类缺陷第三次（2.9.0 漏 `script_hygiene.py`、2.11.0 漏 `structure_check.py`，均由 2.15.0 补齐）——手工维护的 `files` 清单与 `MANAGED_MODULE_RELATIVE_FILES` 各自演进，漏项只在下游 npm 安装后炸成 `ModuleNotFoundError`，本仓库测试全绿。本版补齐并新增守卫用例 `test_package_files_cover_every_managed_module`（`tests/test_cli_surface.py`）按真源逐项比对，堵掉第四次。
- 修订 usage 边界表述并用 ADR 登记：`docs/contracts.md` §6 原文「不提供…或 usage metrics」与 `docs/architecture.md` 第 19、81 行「不建立 usage 采集层／任务级 usage 遥测」与本功能字面相抵。三处均改为「不建立任务级 usage 采集或遥测」，并指向新增的 `docs/contracts.md` §9 本地使用观测合同（事件 schema、落盘与忽略机制、config 开关、`usage report` 命令契约与五条边界）。原表述的两条动机——不让每个业务任务承担遥测成本、不采集用户授权与 Codex usage——在新边界下仍然成立且原句保留。决策记录见 ADR `usage-log-local-command-face-only`；知识资产见 `docs/knowledge/usage-observability.json`。
- 对冻结方案的两处偏差（来源是真实运行证据，非事后放宽）：事件新增 `result` 字段（取 `payload["status"]`，仅字符串时写入），因为退出码不足以表达结果；`usage report` 的验收返工率分母取退出码 0 与 3 两种，因为 `acceptance record` 的退出码是 `0 if result["status"] == "passed" else 3`，退 3 表示记录已存入但整体验收未通过，只认 0 会让分母只数到最后一条把资产翻绿的记录。退出码 3 在 `project upgrade`、`plan settle` 里语义各不相同，故命令分布只按退出码取值分桶、不贴成败标签。

## 2.15.2 - 2026-09-13

- 受管 pre-commit 新增项目级扩展点（`scripts/githooks/pre-commit`）：assets-check 通过后若存在 `scripts/githooks/pre-commit.local` 则在同一 shell source（可用 `$PYTHON_BIN`，非零退出即中止提交）；该文件随项目提交、不计入受管指纹，升级/卸载不再与项目自定义检查冲突。动机：demo-desktop/mobile 为挂两仓契约镜像校验分叉了受管钩子（commit 后每次 upgrade 撞 install_conflict、`project check` 恒报 githook_drift 红），扩展点让这类项目级检查不必分叉受管文件；受管入口（AGENTS.md/CLAUDE.md/插件 managed-entry）同步写明用法。新增用例：local 钩子被 source 且放行、local 失败阻断提交（`tests/test_project_install.py`）。

## 2.15.1 - 2026-09-12

- 验收哲学转向 agent 自检：受管入口（AGENTS.md/CLAUDE.md/插件 managed-entry）明确——改动产生运行态行为（页面、接口、应用、命令或安装流程）的任务完成后，agent 必须自己走一遍详细的模拟器/本地联调验证（可用 mock 数据），确认功能流程正常、视觉与交互对用户友好，发现不友好之处直接重新优化并复验；功能、视觉与交互体验的验证不再推给用户；纯文档、只读或不改变行为的任务只做与改动对应的验证，仅真实硬件、系统权限等本地确实无法运行的层才准备最低成本环境交用户最短确认。
- frontend_ui 模板 `runtime_acceptance` 字段补 guidance（`plan-templates/profiles/frontend-ui.json`）：运行态走查由 agent 自己执行，按真实用户流程逐项验证功能、视觉与交互，不友好直接优化，通过后才允许收尾；此前该字段无 guidance，弱模型默认把运行态验收写成「由用户确认」。
- `user_acceptance` 定义同步收缩：docs/contracts.md 验收类型、L5 层级表与 SKILL.md L5 说明移除「主观体验」，限定为真实硬件、系统权限等 Codex 本地确实无法操作、必须经用户确认的结果；docs/testing.md 普通任务验收口径同步。`--user-confirmed` 门禁与 user_pending 交接合同不变。
- 修复 dsh-plugin `seed-vendor` 漏拷 `structure_ts_functions.cjs`（`dsh-plugin/scripts/seed-vendor.mjs`）：引擎模块过滤只认 `.py`，2.15.0 起该 .cjs 是受管模块，seed 缺它即过不了 `validate_project_source`，`extract-block`/pretest/prepack 自 2.15.0 起实际不可用；过滤改为 `.py`+`.cjs`，与 2.9.0 `script_hygiene.py` 漏拷同类，均已被「读目录而非手写清单」防住一半、本次补上扩展名另一半。

## 2.15.0 - 2026-09-11

- Structure 函数级体量检查从仅 Python 扩展到 Go 与 TS/JS：Go 按 gofmt 约定（`func` 起于行首、`}` 收于行首）做行级匹配，闭包计入外层函数，接收者含泛型可识别；TS/JS（.ts/.tsx/.js/.jsx/.cjs/.mjs）经新增受管模块 `scripts/structure_ts_functions.cjs` 借用目标项目 `node_modules`（或 `*/node_modules`、`DOCS_HARNESS_TS_MODULE_DIR` 指定目录）里已有的 typescript 编译器解析，harness 自身不新增任何依赖；node 或 typescript 缺失时降级为文件级：改动含 .ts/.tsx 时输出一条 WARN（TS 项目必然自带 typescript，缺失即环境不完整，strict 下按 WARN 失败），只含纯 JS 时在 `structure check` 的 `notes` 字段记录、不出 WARN，与 2.11 的文件级口径一致。测试文件不做函数级判定（describe/it 回调天然超长）；作为调用实参的匿名函数按 `callee#cb` 命名、同名取最大。`structure report` 新增 `function_check_languages` 字段。动机：下游 demo-app 两批搬移产生 531/367/184/150 行的 TS 函数而 assets-check 全绿，护栏对其主语言完全失明；扩展后该项目存量超线函数由 93 升至 621。决策记录见 ADR `structure-ts-parser-borrowed-from-target`。
- 修复 npm 包清单遗漏受管模块：`package.json` `files` 自 2.9.0/2.11.0 起未收录 `scripts/script_hygiene.py` 与 `scripts/structure_check.py`（`npm pack --dry-run` 可复现），从包安装会缺模块；本版补齐并收录新增的 `structure_ts_functions.cjs`。
- 安装配置 `installed_module_fingerprints` 新增 `structure_ts_functions.cjs` 条目，schema 不变，v12 项目经 `project upgrade` 平滑升级。

## 2.14.1 - 2026-09-11

- plan check C5 符号存活性扫描的白名单 `PLAN_CHECK_SOURCE_SUFFIXES` 补入 `.dart`（吸收 demo-mobile c3e5d41 下游生产热修）：Flutter 项目的 Dart 源码此前不参与符号命中扫描，plan check 会把实际已落地的关键符号误报为死符号、并反向漏登未登记文件。与 2.11.2「未登记文件扫描补 .dart」是两条独立路径，本次补齐另一条。

## 2.14.0 - 2026-09-11

- assets-check 跨资产关系补齐结算泄漏预警的超期形态（2.13.0 只落地了「关联 Acceptance 已全部结项但 Plan 未 settle」与 plan check C8 符号落地两种）：Plan 冻结（`frozen_at`）超过 90 天仍未 settle 且仍处活路径时输出 WARN，附 `plan settle --status implemented|deprecated` 指引。阈值复用 `ASSET_STALE_DAYS` 单一来源，与 pending Acceptance 超期 WARN 同口径；v2 存量方案与 brief 级方案（无治理合同、本就无 settle 动作）不触发。
- 报错自解释收尾：`plan settle --governance-input` 与 `acceptance settle --input` 的「包含未注册字段」错误现在列出具体字段名（2.13.0 已覆盖 plan/knowledge/acceptance 三个 create 输入路径，本次补齐两条 settle 路径）。
- SKILL 默认规则新增上游补丁纪律：下游 assets-check / plan check 报出引擎自身缺陷时，收尾必须评估是否开上游补丁任务——值得修的登记项目 TODO.md（复现命令、期望行为、涉及版本），不得直接改动下游已安装引擎副本，由用户在上游仓库主动开启补丁任务。

## 2.13.0 - 2026-09-11

- `plan select` 输出新增 `selection_ref`（selection 指纹）并自动把选择结果缓存进本机 `.git/docs-harness/plan-selections/`；`plan create --selection` 现可直接接受 `sha256:<指纹>` 引用该缓存（无 git 环境或缓存未命中时报错附下一步指引），消除下游反复出现的「把 sha256 指纹当文件路径传给 --selection」试错。无 git 环境下缓存静默降级，原文件路径用法不变。
- `plan select` 新增 `--task <任务描述>`：自动附带相关活跃 Knowledge 事实（`knowledge_hits`，复用 knowledge query 的分词与预算，上限 5 条/2000 字符），把知识复用从「主动记得去查」变为「默认被喂」；不带 `--task` 且项目存在活跃 Knowledge 时输出 `knowledge_hint` 提示。新增 `--query` 误用拦截：报错明确指向 `knowledge query --query`（下游曾把 plan select 当知识查询连试 7 次）。
- `plan create` / `acceptance create` 新增 `--dry-run`：与正式创建同参数，一次性收集并返回全部输入错误（未注册字段、缺失必填、title/key_symbols、bugfix 校验合同、治理声明、输出路径与已冻结/已存在冲突），`writes: none` 保证零落盘，消除逐字段试错式修复（下游单任务曾连续 6 次校验失败）。真实创建路径仍抛首个错误，报错顺序与文案不变。支撑重构：`plan_governance.collect_bugfix_plan_errors` 与 `acceptance_assets.collect_input_errors`/`collect_create_errors` 改为错误收集器，原校验函数成为「抛首个错误」的薄封装。
- 结算泄漏预警（下游实证形态：代码已交付但 plan 长期挂「有效」）：assets-check 跨资产关系新增 WARN——关联 Acceptance 已全部结项但 Plan 未 settle；plan check 慢检查新增 C8——横幅为有效但关键符号已全部在 docs/ 之外源码命中，提示 implemented 或 deprecated。两者均为 WARN 级，不动门禁。
- 报错自解释增强：`plan create`/`knowledge create`/`acceptance create` 的「包含未注册字段」错误现在列出具体字段名。
- 受管入口（AGENTS.md/CLAUDE.md/插件 managed-entry）同步写明 selection_ref 用法与 --dry-run 预检建议。

## 2.12.3 - 2026-09-09

- 受管入口「结构护栏」新增第 5 条「搜索面收敛」（`scripts/harness.py` 的 `_GENERIC_STANDARDS`，四条改五条）：禁止无界递归检索——不得从仓库根对 `.` 做递归搜索，也不得让工具自行决定范围；路径必须落到本次任务相关的具体目录或文件且够用即止，并排除 `node_modules`、`.git`、构建产物（`dist`/`build`/`out`/`coverage`/`target`/`__pycache__`）、依赖缓存与生成物目录。动机：此前只有「仓库级全量测试」的边界规则，agent 检索路径写宽时无规则可依，实际从仓库根扫 `.`，走进 `node_modules`/`.git`/构建产物/生成目录，扫不出结果还拖慢任务；引擎自身的 `plan_check_walk_files` 剪枝与 `PLAN_CHECK_EXCLUDED_DIRS` 早已按此口径实现，agent 侧缺对应纪律。`AGENTS.md`、`CLAUDE.md` 与插件 `managed-entry.md` 同步刷新。

## 2.12.2 - 2026-09-09

- 修复 plan check 对「新文档同名取代归档草稿」工作流的误伤（上游合入下游 demo-desktop 103b360 生产验证补丁）：`scripts/harness.py` C2 归档泄漏与 C3 旧路径死链两处循环，当 docs/plans/ 存在同名活文档时跳过该 basename——活索引条目与仓内引用指向的是活文档，不构成泄漏或死链；无同名活文档时原检查不变。新增回归用例覆盖活文档+归档同名场景。

## 2.12.1 - 2026-09-09

- frontend_ui 模板 `design_system_reuse` 字段补 guidance（`plan-templates/profiles/frontend-ui.json`）：明确视觉与交互代码同样适用「先复用后新写、重复即抽象」——颜色/间距/字号/圆角/阴影必须收敛为设计 token 单一来源、禁止散落硬编码，相同或相近的组件/样式/交互模式第 3 次出现必须抽为共享组件或样式模块（两次保持原样），优先复用项目已有设计系统与组件库。此前该字段无 guidance，弱模型不知道复用标准，容易把通用规则的「逻辑」狭义理解、漏掉视觉与交互代码的重复治理。

## 2.12.0 - 2026-09-09

- frontend_ui 方案模板加入质量基线与文案受众约束（`plan-templates/profiles/frontend-ui.json`）：`components_interactions` 与 `visual_responsive` 字段新增 guidance，要求交互与视觉方案以 Dribbble、Behance 等顶尖设计平台一流作品为质量基线，不接受「能用就行」的默认样式堆砌；新增必填字段 `consumer_copy`（界面文案与受众），要求所有用户可见文案面向普通消费者——禁止技术术语、错误码、变量名与内部概念。guidance 随 `plan select` 输出投影给执行模型，brief 级不带 profile 字段不受影响；存量已冻结方案不追溯。

## 2.11.2 - 2026-09-01

- 修复 Structure 未登记文件扫描遗漏 `.dart`：`CODE_SUFFIXES`（`scripts/structure_check.py`）补入 `.dart`，Flutter 项目新增未登记 Dart 文件不再静默失明（此前 `structure check/report` 对 Dart 恒报通过，下游只能人工比对发现 CODEMAP 漏登）。缺陷来自下游 AIGlasses 反馈（`docs/handoffs/DocsHarness-缺陷报告-2026-08-28.md` 缺陷三）。
## 2.11.1 - 2026-08-28

- 修复 git 钩子安装对第三方钩子的静默屏蔽：`scripts/githooks/setup.sh` 不再设置 `core.hooksPath`（替换语义会让 `git lfs install`、husky 等装在 `.git/hooks` 的钩子全部失效，LFS 场景下 `git push` 只推指针文件且无报错），改为经 `--git-common-dir` 解析真实钩子目录并安装带标记的三行转发 shim，与各工具按文件名共存；检测到旧版设过的 `core.hooksPath`（路径归一化比较）时主动清除迁移，目标位置已有非本工具 pre-commit 时拒绝覆盖并退出 1，幂等且兼容 worktree；执行后列出钩子目录下共存的其它钩子。实现单一来源仍是 `scripts/githooks/pre-commit`，shim 只转发退出码。
- 修复受管钩子入库缺可执行位：`scripts/githooks/pre-commit` 与 `setup.sh` 入库模式由 100644 修正为 100755（此前类 Unix 克隆上 pre-commit 静默不运行，assets-check 提交闸门失效；Windows 上不可见）。`project check` 新增 yellow finding `githook_index_mode`：受管钩子索引模式非 100755 时报出（内容指纹比对检测不到模式差异），覆盖下游 filemode=false 环境再次以 100644 提交的传播路径。
- `project check` 新增 yellow finding `githook_hookspath_conflict`：`core.hooksPath` 已设置且真实钩子目录存在非 sample 钩子时报出，提示这些钩子当前不会运行。
- `project uninstall` 同步清理 setup.sh 安装的转发 shim（按 `docs-harness-hook-shim` 标记识别，不动他人钩子），preview 的 would_remove 同步列出。
- 受管入口措辞修正：「新克隆机器先运行 setup.sh」补全为 `scripts/githooks/setup.sh` 全路径。
- Structure 文件红线由 500 行放宽至 600 行（`FILE_RED_LINE`，函数 60 行不变；受管入口体量预警文案与测试断言同步），消除中大型控制器「每次改动必触发体量评估 WARN」的预警疲劳。

## 2.11.0 - 2026-08-27

- 体量规则由“函数超 60 行或文件超 500 行必须拆分”收敛为“超过阈值必须进行结构评估”：仅在多重职责、跨层混合、存在独立变化方向或难以独立测试时按职责拆分；职责单一且拆分只会增加跳转、耦合或样板代码时允许保留并说明理由。Structure 仍以相同阈值提供增量 WARN，但提示改为评估职责而非直接处方；移除测试中受管模块必须小于 500 行的硬失败，避免 AI 为满足数字机械切割。
- 新增 Structure 结构护栏检查（`scripts/structure_check.py`）作为 `assets-check` 第六个 checker，全部 WARN 级：增量体量检查只对本次改动（工作区+暂存+未跟踪 vs HEAD）归责——新增文件超 500 行红线、既有文件本次净增突破红线、已超标文件单次净增 ≥50 行、Python 新增函数超 60 行红线或既有超标函数单次增长 ≥10 行（`ast` 测量，零依赖；其他语言只做文件级）。动机：存量阈值检查对遗留大文件恒报会造成 WARN 疲劳，增量归责让每条警告都指向本次任务；WARN 不 FAIL，拆分与豁免的处方权留给人。非 git 目标 checked=0 跳过，与 ScriptHygiene 同口径。
- 新增 `docs/CODEMAP.md` 代码能力索引：条目格式「模块路径 — 职责 — 公开接口」；Structure 检查校验登记路径存在、公开接口符号存活，并对本次新增且未登记的代码文件（测试文件豁免）出 WARN——复用失败的根因是检索失败，索引让"先复用后新写"有稳定入口。init/upgrade 缺失即建 CODEMAP 脚手架，已存在零覆盖；无 CODEMAP 的项目整体跳过相关检查，不产噪音。
- 新增顶级命令 `structure`：`structure check` 单独运行增量检查（分批交付的批次验证点用）；`structure report` 输出存量结构债报告（超红线文件/函数、CODEMAP 覆盖缺口），供定期整理任务消费——增量检查不可见的既有债由报告按需暴露。
- Full 方案模板新增必填字段 `module_interfaces`（模块划分与接口骨架）：复杂任务动手前冻结模块清单、对外接口符号与复用路径，实施骨架先行；brief 级不变，简单任务零负担。受管入口同步新增「结构护栏」规范与「抽象同样要证据」条款（不为尚未出现的复用场景预留抽象层）。
- 受管入口运行模式清单合入下游 dispatch/demo-app 以 2.10.3 号验证的纪律行：改动涉及用户可见行为、对外接口或命令契约、版本发布时同步更新 CHANGELOG，任务产生待跟进事项时登记 TODO；2.10.3 版本号就此消化，两项目升级到本版不丢补丁。
- 安装配置升级为 `project-config/v12`（新增 structure_check 模块指纹），v1-v11 单向平滑升级。升级预检依赖各项目 config 自带模板指纹（经核实全部下游项目指纹健康），不新增 legacy 模板指纹条目。
- 版本说明：本条目功能曾在本地分支以 2.10.0 号交付，与远端已发布的 2.10.0（证据准入加固）撞号；收敛时在 2.10.2 基础上重建并重标为 2.11.0，原始提交保留于 backup/pre-converge 分支。

## 2.10.2 - 2026-08-23

- 修复 2.10.1 的 `plan check` INDEX 条目匹配回归：链接 token 匹配（防同名文档误伤）未兼容表格式索引的反引号路径条目（如 demo-app 系项目的 `` `plans/<name>.md` `` 表格行），导致存量合法索引被整批误报"缺少条目"。现抽出 `plan_index_doc_tokens()` 统一定义两种合法引用形态（Markdown 链接与反引号路径），活文档条目与归档泄漏两处检查共用；归档文档以反引号形态留在活索引仍按泄漏处理，防误伤语义不变。

## 2.10.1 - 2026-08-23

- 修复 plan check C2 同名误伤（源自 dispatch 下游 2d186f4 生产验证补丁，本次上游合入）：`scripts/harness.py` 活索引条目匹配与归档豁免过滤由裸子串改为链接 token `(plans/<basename>)`（与 `update_plan_index_text` 的 link_tokens 写法一致）——INDEX 验收等其他区块存在与方案同名文档（如 `acceptance/foo.md`）时，归档方案不再被误判泄漏、活文档条目也不再被同名他区块条目顶替。动机：下游 acceptance 区块与 plans 区块出现同名文档后，`plan check` 误报「归档文档仍出现在活索引条目中」阻塞收尾。
- Plan 反向登记维护支持归档回退解析（同源自 dispatch 2d186f4）：`scripts/plan_governance.py` 新增 `_pair_exists()`，`_plan_pair()` 增加 `allow_archived` 参数——`plan_ref` 登记时指活路径、方案随后被 `plan settle --status deprecated` 移入 `docs/plans/archive/` 的场景，反向登记维护按归档位置回退解析；`add_acceptance_ref`/`remove_acceptance_ref` 透传 `allow_archived_plan` 关键字参数，默认行为不变。
- 修复 acceptance settle superseded 半完成状态（同源自 dispatch 2d186f4）：`scripts/acceptance_assets.py` 退出 Plan 反向登记（`allow_archived_plan=True`，含指纹重算）前移到归档动作之前，解析失败即中止零副作用；后续任何失败补偿回登记，与 create 的回滚方向对称。动机：旧顺序先归档验收资产再退登记，Plan 已归档时退登记必败，留下「验收已归档、Plan 反登记未清」的半完成状态。
- 新增 4 项回归测试（`tests/test_v2_direct.py`）：归档方案与验收区块同名文档不误判泄漏、活文档条目必须命中 plans 链接 token、Plan 归档后 superseded 干净退出反向登记、退登记失败零副作用。

## 2.10.0 - 2026-08-23

- 验收证据准入加固（上游合入下游 downstream-dsh-app fc3da39 的生产验证补丁）：`scripts/harness.py` 新增 `git_ignored_refs()`/`assert_evidence_usable()`，验收证据与失败归因证据两处登记入口（`build_stored_acceptance_record`、`normalize_failure_attributions`）统一经 `git check-ignore` 判定——证据落在 git 忽略路径（如 `build/`）直接拒绝登记（`acceptance_evidence_ignored`），杜绝「登记时通过、证据从不进仓库、清理后引用永久失效」的复发；`docs/acceptance/evidence/` 等入库路径放行，不存在文件仍报 `acceptance_evidence_missing`，非 git 目标不被 check-ignore 锁死。动机：下游真实项目曾因证据目录被 git 忽略导致登记成功但证据永不入库。
- Acceptance 校验改为最新记录语义（同样源自 downstream-dsh-app fc3da39 生产验证，本次上游合入）：`scripts/acceptance_assets.py` 的 `_validate_live_refs` 只对每个 criterion 的最新一条 record 校验证据存在性与用户确认，被 `--reaccept` 重验取代的历史记录成为纯留痕，不再永久卡住 `acceptance check`/`assets-check`；最新记录违规仍 FAIL，settled 豁免不变。动机：重验修复后旧记录的失效证据引用本应是历史留痕，旧语义却要求已作废证据永久存在，干净克隆无法通过检查。
- upgrade preflight 指纹偏离类 `install_conflict` 聚合报错：受管文件本地修改不再先撞先报只列第一个文件，改为一次性列出全部偏离文件并附三条出路（恢复安装版本后重试升级／确需保留的修改合入 docs-harness 随新版本升级／保持分叉则跳过升级），`extra_payload.install_conflicts` 携带结构化清单（path/reason/actual_fingerprint/allowed_fingerprints）供 agent 消费；symlink、非常规文件、安装指纹无效等结构性错误保持即时抛，`code=install_conflict` 与退出码不变。动机：下游升级时先撞先报让人和 agent 都无法一次看清全部偏离、也无法据此行动。
- 修复 `adr --help` 尾部注释一字一行乱码（上游合入下游 downstream-dsh-app ea4785a 的 tuple 修复，2.8.0 引入）：`ADR_EPILOG` 调用 `_schema_example_block` 时把裸字符串作为 `notes: Sequence[str]` 传入，被 `lines.extend(notes)` 逐字符展开；修复落在调用点，裸字符串改为单元素元组，函数内不加 isinstance 兜底。其余调用点 notes 实参均已是元组常量，一并排查确认无同类问题。

## 2.9.1 - 2026-08-18

- 修复已结项验收资产仍要求证据文件（`output/`、`docs/testing/logs/` 等）真实存在的问题：证据目录按规约不入库，结项后资产是封存的历史记录，继续校验导致干净克隆永远无法通过 `acceptance check` / `assets-check`；现在 `settled_at` 存在的资产豁免证据存在性校验，结项前要求不变。
- 测试基建 Windows 兼容修复：`write_v5_install` 改用 `write_bytes` 避免换行转换导致规则指纹失配；`npm pack` 经 `cmd /c` 调起且 npm 缺失时显式 skip；4 个 symlink 安全测试增加能力探测，无权限环境按原因跳过。

## 2.9.0 - 2026-08-18

- 新增 ScriptHygiene 脚本卫生检查（`scripts/script_hygiene.py`）：对 tracked 脚本（`*.sh`/`*.iss`/`*.bat`/`*.cmd`/`*.ps1`）做全仓字节级混合行尾扫描，同一文件混入 CRLF 与裸 LF 即 FAIL 并指明两种行尾各自行数；目标非 git 仓库或 git 不可用时跳过（checked=0，不产 WARN，避免 `--strict` 对环境性跳过误报——pre-commit/CI 永远在 git 仓库内运行）。动机：入库内容已被 .gitattributes 的 eol 规则规范化，真正的隐患是磁盘工作区的混合行尾脚本——它是字节级编辑事故（转义塌陷、锚点漂移、伪 \r 匹配）的首要来源。各项目仍应在 `.gitattributes` 为脚本类型钉死 eol（如 `*.sh eol=lf`、`*.iss eol=crlf`）从源头预防。
- 检查作为第五个 checker 并入 `assets-check` 统一编排（`_run_asset_checker` 通用通道，失败/警告聚合与 checked 计数复用现有形状），pre-commit `--fast` 与 CI `--strict` 同一真源，不依赖各机器钩子是否激活。
- 安装配置升级为 `project-config/v11`（新增 script_hygiene 模块指纹），v1-v10 单向平滑升级；init/upgrade/diff/check/self-test 全链路消费。

## 2.8.0 - 2026-08-17

- 破坏性变更：顶级命令 `docs-check` 删除，Plan 域文档可发现性检查收编为 `plan check`（与 `knowledge check` / `acceptance check` 对称），无兼容别名；直接调用 `docs-check` 将由 argparse 报错（退出码 2）。官方 pre-commit 与 CI 均只调 `assets-check`，不受影响；自定义脚本需改用 `plan check`。
- 内部标识符同步更名：`command_docs_check` → `command_plan_check`，`docs_check_*` helper → `plan_check_*`，`DOCS_CHECK_*` 常量 → `PLAN_CHECK_*`，错误码 `docs_check_unreadable` → `plan_check_unreadable`；检查规则 C1-C7 与 fast/strict 语义零变更。
- 受管入口、SKILL.md、README.md 现行用法同步为 `plan check`；`docs/INDEX.md` 历史条目关键符号同步为 `command_plan_check`；历史文档正文（旧 CHANGELOG 条目、审计与已实施方案）保留原样。
- 新增 ADR 第四类受管资产：`adr create/settle/check`（docs-harness/adr-input/v1、adr-asset/v1），`docs/adr/` + archive + README + INDEX 受管区块；决策定稿不可改（无 update），失效用 `adr settle --status deprecated|superseded`（superseded 需 `--replacement`）归档；指纹防篡改、supersedes 引用校验复用 managed_assets 通用层。ADR 检查按 projection marker 界定所有权（`AssetSpec.marker_scoped`）：目录中既有的手写 ADR 文档不受 JSON 成对要求约束，与 Harness 资产共存。
- init/upgrade 缺失即建项目级 `CHANGELOG.md`、`TODO.md`、`README.md` 骨架，已存在文件零覆盖；`project check` 对缺失的 CHANGELOG/TODO 出 red、TODO 条目格式问题出 yellow；`release sync --strict` 强制 CHANGELOG 顶部版本与 VERSION 一致。
- 安装配置升级为 `project-config/v10`（新增 adr_assets 模块指纹），v1-v9 单向平滑升级；uninstall/diff/check/self-test 全链路消费。

## 2.7.2 - 2026-08-16

- Acceptance 收尾提效：`acceptance record` 的 evidence_layer 校验从「与 criterion 字面一致」放宽为「同 L 层即接受」（`ACCEPTANCE_EVIDENCE_LAYERS` 映射不变，focused_test↔repository_full_test 可互换补记），消除同层补记被 `acceptance_record_mismatch` 误拒后的改输入重试。
- 新增 `acceptance settle --input`（`docs-harness/acceptance-settle-input/v1`）：结项时一次带入剩余 pending criterion 的批量记录并原子结项——先全量预检（criterion 存在/当前 pending/不重复/三要素匹配），任一失败整体不落地、资产指纹不变；空 records 等价不传 --input；user_acceptance 的 passed 记录仍须 `--user-confirmed` 与确认原话。N 条 pending 的收尾从 N+1 次调用降为 1 次。
- 单条 record 与 settle 批量路径共用同一份输入校验与记录构造（`build_stored_acceptance_record`）及资产层三要素匹配（`_match_record_to_criterion`），无复制微调；`acceptance --help` 新增 settle --input 示例块。
- 体量红线中单个文件上限由 400 行放宽至 500 行（函数 60 行不变；受管入口文案、上游测试断言同步），消除 plan_governance 等模块「差十几行就误触发拆分」的预警疲劳；控制器 anti-legacy 守卫（符号黑名单）不受影响。
- `release sync` 版本传播面补齐：新增 plan-templates 各模板 `version` 字段与 `evals/evals.json` 两个真源（check 模式检出漂移、--apply 一并修复，模板间版本不一致时以排序拼接串显式暴露），不再依赖自升级校验与发版门禁测试事后兜底；`self-test` 的 script_version 对源包同步强校验这两处。

## 2.7.1 - 2026-08-15

- 受管入口「文档可发现性规范」明确 docs-check 运行时机：方案起草与反复调整期间不运行 docs-check，闭环校验在提交前或 plan settle 时执行一次即可，pre-commit 与 CI 的 assets-check 已包含该检查；消除 agent 将"同一次提交内完成闭环"误读为编辑粒度触发、导致方案起草期反复全仓扫描空跑的问题。docs-check 实现与 pre-commit/CI 触发点不变。

## 2.7.0 - 2026-08-15

- 新增统一 `assets-check [--fast] [--strict]`：聚合 Plan、Knowledge、Acceptance 领域检查与跨资产关系，结构/Schema/指纹/索引/引用破坏为 FAIL，声明矛盾和长期 pending 等为 WARN；零资产但安装结构完整的项目通过。
- pre-commit 从只运行 `docs-check` 升级为 `assets-check --fast`，覆盖三类资产机械完整性；新增 GitHub Actions `assets-check --strict` + `npm test` 完整防线，慢速符号存活与 Git 时效检查只在非 fast 路径运行。
- Plan 模板与资产升级到 v3：Full Plan 必填 `acceptance_required` 和单字段 `knowledge_impact`，`plan settle --governance-input` 机械验证已结项 Acceptance、活跃 Knowledge 引用或 unchanged 理由；Plan v2 保持只读兼容且不回填。
- Acceptance 创建时自动维护 v3 Plan 的 `acceptance_refs[]`，superseded 时移除旧反向引用；failed Acceptance 可作为真实终态完成流程闭环，但 Plan settle 输出 WARN，不伪装验收通过。
- 新增 `asset_checks.py` 与 `plan_governance.py`，统一检查编排、跨资产规则、Plan 指纹与反向登记；安装配置升级为 `project-config/v9`，受管提示词明确 Knowledge → Acceptance → Plan 结算顺序。
- 修复 2.4.1 发布配置记录的方案模板指纹与实际发布文件不一致、导致合法项目无法升级的问题：仅对白名单中的 2.4.1 官方文件指纹恢复归属，任意用户修改仍按 `install_conflict` 失败关闭；demo-web 与 demo-app 已完成 2.7.0 下游升级验证。

## 2.6.0 - 2026-08-14

- Plan、Knowledge、Acceptance 形成三类独立受管资产生命周期：Knowledge 新增带 source_refs 的 create/update/query/settle/check、revision 与同键冲突检测；Acceptance 新增目标 create、关联 Plan/Knowledge、逐 criterion record、结项后 reaccept、settle/check 与 superseded 归档。
- 用户验收通过新增显式 `--user-confirmed` 门禁，仅允许写入关联 Acceptance 且输入含用户确认；独立 `acceptance record` 继续拒绝 agent 自行声明用户已验收。合同、聚焦/全量测试、运行、包/安装和用户可见层保持分离。
- `project init|upgrade` 幂等初始化 `docs/plans/`、`docs/knowledge/`、`docs/acceptance/` 及独立 INDEX 区块；项目配置升级为 v8，新增三个受管资产模块指纹，diff/check/self-test/package/uninstall 全链路消费，卸载默认保留用户资产。
- 新增 `managed_assets.py`、`knowledge_assets.py`、`acceptance_assets.py`，将路径、指纹、投影、索引和归档复用层与领域规则分离；托管提示词同步 Knowledge → Plan → Acceptance → Knowledge 的按需闭环。

## 2.5.0 - 2026-08-14

- 建立完整方案生命周期：`plan create` 固定在 `docs/plans/` 同时生成冻结 JSON、可审查 Markdown 与 `docs/INDEX.md` 状态/关键符号条目；新增 `plan settle`，支持已实施追溯和废弃归档，同步移动伴随文件、退出活索引并更新明确 Markdown 链接。
- `project init|upgrade` 幂等初始化 `docs/plans/README.md`、`docs/plans/archive/.gitkeep` 与独立受管方案索引区块，保留项目既有文档正文；`project diff|check`、Git 交付路径和下游升级共同消费该结构。
- `docs-check` 不再把缺失方案体系视为正常 skipped：缺失结构返回失败；目录 README 不再误判为活方案；索引强制 2–4 个关键符号，Harness 生成的 Markdown 必须有同名冻结 JSON。
- brief/full 模板新增必填 `title` 与 `key_symbols`，受管 AGENTS.md/CLAUDE.md 明确 `select → create → execute → settle` 顺序，避免代码流程与提示词脱节。

## 2.4.1 - 2026-08-14

- docs-check C5（关键符号存活性）改为剪枝遍历 + 源码白名单：新增 `docs_check_walk_files` 不进入隐藏/符号链接/剪枝目录，取代 `rglob("*")` 全量枚举与逐条目双 stat，demo-app 仓实测 32.3s→4.6s；新增 `DOCS_CHECK_SOURCE_SUFFIXES` 扩展名白名单与 `DOCS_CHECK_ARTIFACT_DIRS` 产物目录黑名单，构建产物里的旧符号不再算「代码仍是真源」证据；C3 死链扫描复用剪枝遍历，结果集等价。
- C6（横幅时效）实测后保持不动：单次 `git log` 子进程约 25ms，代价可忽略，不满足优化触发条件。

## 2.4.0 - 2026-08-13

- pre-commit 钩子机制回灌为默认安装能力：新增 `scripts/githooks/pre-commit` 与 `scripts/githooks/setup.sh` 模板并进入 `project init|upgrade` 安装面，与方案模板共用同一套指纹归属预检（用户修改拒绝覆盖）、预览 diff、复制与卸载（按指纹只删未改过的钩子）路径；钩子随包分发但不自动执行 `git config core.hooksPath`，init/upgrade 输出附 `githook_activation_hint`，由用户显式执行一次 `scripts/githooks/setup.sh` 激活。
- 项目配置 Schema 升级 `project-config/v7`：仅新增 `installed_githook_fingerprints` 字段；v6 并入已知旧 Schema 集合，`project upgrade` 将 v6 配置平滑重写为 v7，迁移记录保留来源版本。
- `project check` 新增 `githook_drift` 红级检查；受管 AGENTS.md/CLAUDE.md 区块的「文档可发现性规范」补充 pre-commit 强制说明。

## 2.3.0 - 2026-08-13

- docs-check 与「文档可发现性规范」上游化：新增 docs/plans 状态横幅、INDEX.md 符号索引闭环、归档死链、关键符号存活与时效的常驻检查命令 docs-check（含 --strict CI 模式）；受管 AGENTS.md 区块随安装注入同一套规范，plan create 输出附 docs_hygiene_hint 落盘指引；文档体系未建立的项目 docs-check 自动 skipped。
- CLAUDE.md 受管区块改为与 AGENTS.md 共享同一内容源（_managed_content 单点生成），不再是单行指针；两份文档由同一生成器产出，消除双文档措辞漂移。
- 修复受管区块再生成时标记前累积反斜杠的缺陷：受管块改为拼接生成，不再在 f-string 内联标记。

## 2.2.0 - 2026-08-13

- 受管 `AGENTS.md` 区块新增通用工程规范：工作流规则、编码质量规范、防御代码准入、提示词与代码流程同步、测试与验收范围（聚焦优先，按风险扩展）与收尾要求；project init/upgrade 的目标项目自动获得同一套执行纪律。
- 工作流规则改为"每条规则自带触发条件"：验收先行与根因优先在标准明确、修复局部可逆时直接执行，仅当验收有歧义、根因跨模块或修复不可逆时才请求用户确认；分批交付随首批报告批次划分，不再默认前置确认。绝对化措辞收敛为带边界的硬规则，工具 handler/状态机/workflow 改动的消费链证据保留为不可豁免项。
- 新增"防御代码准入"：修复落在状态或数据的所有者层，优先恢复不变量；新增 fallback、retry、兼容分支、catch-and-continue 或重复校验必须有接口契约或可复现证据；无证据的潜在风险只进收尾报告不进代码；禁止以"更保险""顺手加固"为理由扩大修改面。
- 受管区块措辞从 Codex 泛化为 agent（多 agent 宿主共用同一份受管 `AGENTS.md`），高风险动作表述改为"使用原生授权与沙箱"。

## 2.1.0 - 2026-08-10

- Bugfix Profile 新增结构化 `affected_modules`、`verification_scope`、`full_regression_trigger` 与 `failure_attribution`。仓库级全量测试只接受跨模块、公共契约、共享基础设施、依赖/共享夹具或发布门禁原因码；受影响模块模式不得伪造全量触发依据，四项合同进入执行投影。
- Acceptance 输入与记录升级为 v3，新增不可互相替代的 `focused_test`、`repository_full_test`、`local_runtime`、`package_or_install`、`real_device` 证据层，并固定映射到 L2–L5；真实设备行为证据与用户主观确认继续分离。
- 失败验收必须提交 `failure_attributions[]`，逐项记录 `change_related|unrelated|pre_existing|environment|flaky`、摘要、阻断性和项目内证据引用；缺失、重复、未知类别或证据不存在均拒绝记录。

## 2.0.0 - 2026-08-09

- 默认产品合同改为 Codex 直接执行：普通问答、只读检查、代码修改、构建和测试不再要求 `run`、Gate、通用 Plan、旧 Verify 或 Readmission；受管 `AGENTS.md`/`CLAUDE.md` 与 SKILL 明确尊重用户“不使用 Harness”的选择。
- 2.0.0 采用单向迁移，不兼容运行 1.x 文档系统：`run|context|progress|verify|task|background|authorization`、`--legacy-opt-in` 和知识维护 Job 入口从当前 CLI 与控制器移除。
- 新增显式只读 `knowledge query`：按具体问题、可选 scope、条数和字符预算返回短事实与引用；不自动注入、不写知识库，并明确未与运行态比对的冲突边界。
- 新增版本化 `plan-templates/` 与 `plan select|create`：支持 `none|brief|full` 和 `general|frontend_ui|backend_service|bugfix|architecture|migration_release` 双维选择；用户显式选择优先，复杂度与实际修改面采用结构化输入，不从任务关键词猜模板；冻结方案只向执行阶段返回紧凑投影。
- 架构 Profile 新增 `adr_decision`。ADR 由主 Codex 编写，复杂、高风险、跨模块或不可逆决策可选使用只读子智能体复审；已接受决策通过新 ADR supersede，不原地重写历史。
- 新增 `acceptance record`：分离 Contract Check、Behavior Acceptance 和 User Acceptance，使用 L1-L5 真实验收层；Contract Check 不能产生 `behavior_verified`，失败只返回原因和下一步，独立 CLI 只记录 `user_pending`，不能自行宣称用户已接受。
- 删除任务级 Gate 后不再新增 Harness preflight、授权文件、Host Adapter 或 usage metrics；高风险动作完全使用 Codex 原生授权与沙箱，避免重新建立第二套控制系统。
- 项目安装不再创建知识正文或自动派发知识/后台治理 Job；知识不参与控制器 clone-ready 判定。升级会预览并删除指纹归属明确的旧规则、已识别知识地图、受管版本区块和旧 Runtime，保留项目文档、质量账本以及已修改或归属不明文件，并写入纯 `project-config/v6` 迁移记录。
- 当前合同、架构、测试、TODO 和文档地图只保留 2.0.0 产品事实；1.x 方案与审查迁入 `docs/history/`，默认知识查询排除该目录，npm 包改为当前文档白名单。
- 源包和 npm 包删除 1.x 规则快照与旧状态机测试；`docs/history/` 仅留在源码仓库作历史证据，不进入安装包，也不会被默认知识查询召回。

## 1.8.2 - 2026-08-09

- 修复 repowiki 知识卡注入"过宽、重复、低相关、被静默截断却标记完整交付"的问题：`**`/`*`/空 scope 的全局卡不再参与 scope 自动匹配（fnmatch 的 `*` 可跨 `/`，旧逻辑下任意任务都会召回全部全局卡），改为进入候选池经相关性评分（name 命中权重 2、category 权重 1，CJK 长 token 4 字符滑窗部分匹配，阈值 2，top 3）后限量选中；单次任务选中总数受 `DOCS_HARNESS_REPOWIKI_SELECT_LIMIT`（默认 8）硬上限约束。`knowledge_context.selection` 记录 text/scope/relevance 三类选中、候选池规模与被过滤数量，选卡依据全程可审计。
- context 交付新增估算 token 预算：`DOCS_HARNESS_CONTEXT_TOKEN_BUDGET`（默认 6000，约 3 字符 1 token 保守估算）内按序内联全文，放不下的条目只输出 `ref + fingerprint` 进 `omitted_refs`，并提示宿主按需 Read 原文；单个条目超出整个预算时截断正文并打 `content_truncated` 标记，杜绝空交付。省略项不计入已交付指纹，后续 stage 会在各自预算内自动重试，可分阶段交付完毕。
- 交付标记诚实化：context 响应新增 `delivery`（预算/估算用量/交付数/省略数/是否截断），收据新增 `omitted_refs`、`estimated_tokens`、`budget_tokens`、`truncated` 字段；存在省略或截断时，本次响应内 `knowledge_context.coverage` 降为 `partial`、`context_quality` 降为 `degraded`，不再无条件宣称完整交付。
- 新增 `test_v182_*` 合同测试：全局卡跳过 scope 自动匹配、CJK 相关性选中、候选池 top-K 限量、选中上限生效、预算省略与单项截断、预算内交付保持 complete、收据缓存命中路径不变。

## 1.7.7 - 2026-08-08

- 修复宿主连续把 `workspace_write`、`answer`、`answer_only` 等跨层概念误填为任务意图后只能盲试的问题：受管入口现在从控制器意图映射生成完整分组，明确区分 `task_intent`、`mutation_profile` 与准入状态；`invalid_task_intent` 保持失败关闭、不接受别名、不自动猜测，同时返回识别层级、合法意图、候选项和 `admission_persisted=false`。新增真实模拟回归，证明错误准入零状态残留，改用 `review_light` 后只创建一个 `read_only + answer_only` 任务。

- 新增 `answer_only` 只读快路由：纯 `query`、`review_light` 与普通 `git_inspect` 无显式 Gate/证据/验证命令时不生成 evidence checklist、不要求 read_set、不运行 verify，响应直接返回 `next_action=respond`；纯对话和无需项目事实的元问题由受管宿主入口直接回答，不创建 Harness 任务。`审查/评审/review` 归入轻量评审，`审计/audit` 归入 `audit_formal`，兼容显式旧 `audit`。
- 收敛意图与规则误升级：只读讨论中提到“修改、升级、git fetch/pull、发布”等动作不再升级变更面，只有明确祈使或“并/然后/随后”等执行连接词才保留动作意图；仅声明 `read_scope` 时缺省保持 query。Harness Home 关键词仅对工作区/外部写入选规则，只读与 Git 元数据任务必须靠显式 Gate，不再因讨论安全、API、测试、UI 或发布被追加证据。
- `git_commit` 补齐专属控制器后检：准入冻结 HEAD、分支引用、工作区内容和候选变化路径；verify 验证 HEAD 单步前进、仅当前分支 ref 变化、提交路径来自准入前变化、索引与 HEAD 一致且工作区内容未被提交动作改写，并由 `git_commit_result` 受控收据闭环，不再要求任意宿主补证。
- `.qoder/repowiki` 外部知识源补齐显式阅读指令：只要目标目录存在，任务包、首次/二次准入、context 与 task status 响应均通过 `context_instructions` 提示宿主在了解项目架构和模块知识时优先阅读 `.qoder/repowiki/zh/content/` Wiki 与 `.qoder/repowiki/knowledge/zh/` 知识卡；project init/upgrade 同步把条件式指令写入受管 `AGENTS.md`。既有只消费、按任务选卡和不写 repowiki 的边界不变。
- 写任务准入改为双声明失败关闭：宿主必须提交 `intent_assessment` 与 `gate_assessment`，显式意图不再被文本关键词升级；初始路径只判断文档/代码/测试结构 Gate，安全、发布等项目语义边界改由 `gate_path_rules` 显式映射。
- 证据信任与 JSON 内的 producer 名称解耦：宿主 `evidence-declaration/v1` 与外部 v2 收据统一为 `reported`，不得冒充 controller producer；高风险证据和并发归因只接受受控内部入口。`evidence_checklist` 新增 `trust_requirements`，高风险项不再生成可自填骨架。
- 自动 `workspace_attribution` 只证明写入归属，不再单独完成写任务；没有其他语义验收要求时，完成清单至少要求 `change_review`。fast track 最小集改为 `code_diff + change_review`。
- 取消 verify 内 write_scope 自动扩围和旧证据重绑；任何新路径都返回 exit 4 重新准入，`readmission_hint` 同时携带范围并集、意图声明和 Gate 声明。失败响应新增有序 `recovery_actions`，验证命令失败明确返回 `retry_verification`。
- `task changes-preview` 改为纯工作区分区预览：返回 `changed_in_write_scope|changed_outside_write_scope|changed_in_read_scope` 与 `attribution_status=unknown_until_evidence`，不再宣称与 verify 归因同源。

## 1.7.6 - 2026-08-08

- 新增按实际变更面选择验证强度的测试策略：同一行为快照最多一次完整回归，行为代码、依赖和公共夹具未变时复用已有全量证据；版本、说明和元数据变更只做轻量发布检查；下游同步只验 preview/apply/diff/check 与受管文件摘要。策略写入 `docs/testing.md` 真源、`SKILL.md` 操作规则和下游 `AGENTS.md` 受管模板，长测试默认安静输出，避免重复回归和无效上下文消耗。
- 新增 `git_commit` 受控意图（本地提交层）：触发词「git commit」「commit」「本地提交」「提交改动」「提交代码」「提交当前」「提交工作区」「提交暂存」（裸「提交」刻意不收，避免「提交证据/提交方案」误判），变更面 `git_metadata_write`（写 `.git` 对象/索引/分支引用，不改工作区、不触远端），默认动作 `read` + `git_commit`，不附带 `git_fetch` 授权；未来子句（「后续再提交」）进 `deferred_intents`，完成体（「已经提交」）只作上下文。修复「先提交当前的用户改动」被回退为 `query` 只读合同、宿主无法据合同执行本地提交的准入误判。
- 移除任务文本关键词 Gate 路由：`infer_gates` 只校验和规范化显式 Gate；提交 `gate_assessment` 时信任宿主模型的语义判断，未提交时只合并既有 `facts.gates` 与 scope 路径推断。删除安全底线词表、floor 推断函数、`gate_decision.floor_added` 和 `GATE_DEFS.terms` 死配置，避免「权限是被谁阻断的」等纯查询被裸词误判为高风险任务；任务中途的实际变更路径绊线继续生效。
- 非 Gate 文本判断保持独立：`load_active_rules` 的规则关键词与交付层需求判定继续使用否定守卫，「不推送」「无需部署」「不要发布」不会误匹配发布规则或派生 `remote_delivery_not_verified`；这两条链路不再参与 Gate 分类。
- 新增或改写 `test_v175_*` 与 `gate_assessment` 合同测试，并把需要指定 Gate 的历史用例统一改为通过 `--facts` 提交正式 `gate_assessment`，不新增第二套 `run --gate` CLI；全量 453 项合同测试通过。

## 1.7.4 - 2026-08-08

- `validate_scope` 增加多路径拼接检测：条目含 `;` `,` `|` `\t` 或连续空格时拒绝并返回 `invalid_scope_concatenated`（附 `suggested_fix`），防止用分隔符拼接的多路径字符串静默进入 `allowed_scope` 导致准入死循环。覆盖 `--scope` CLI 和方案 `执行范围` 两条注入路径。
- `plan_scope_mismatch` 报错 payload 新增 `scope_diff`（`only_in_task` / `only_in_plan` 两个有序列表），将范围不一致的诊断成本从手动比对降为直接读 diff。
- 新增 `test_v173_scope_rejects_semicolon_concatenated` 和 `test_v173_scope_rejects_comma_concatenated` 两个合同测试。

## 1.7.3 - 2026-08-07

- 验收循环五原因码全治理（demo-app 08-06/08-07 质量账本驱动：verify 平均 2.0 轮、一次通过率仅约 28%，非完成原因 `missing_evidence_types` 18、`write_scope_violation` 17、`stale_evidence` 5、`missing_receipts` 4、`concurrent_drift_overlap` 4）：
- write_scope 严格超集增量扩展：合同稳定、唯一阻断为 `write_scope_violation`、无新 Gate、`direct|planned` 路线、无授权要求、非 `git_sync` 时，verify 在同一次调用内以 `write_scope = 原范围 ∪ 越界路径` 重编译任务包（除 scope 外 `STABLE_FIELDS_MINUS_SCOPE` 稳定字段逐字段一致、blockers 为空、`matched_gates` 不新增、planned 额外要求 `plan_fields` 不变，候选 scope 覆盖并集硬断言兜底），`package_revision + 1` 保留 `created_at` 写 `recompiled_at`，既有索引收据与本轮证据按新指纹重绑（`adoption_reason="scope_superset_extension"` 全审计字段，按 source_fingerprint 替换不双写），写 `scope_extension_readmission` 事件后继续同轮证据评估，响应携带 `scope_extended`/`extended_paths`。单任务上限 3 次（事件扫描计数跨包持久），超限 exit 4 `scope_extension_limit_exceeded`；任一前置不满足失败关闭回退全量重准入（授权任务扩围必改授权合同指纹，一律走重准入，无授权绕过）。
- 证据清单前置：准入三处响应（首次 run、二次 run ready、`task status`）携带 `evidence_checklist` 四段（`required`/`conditional`/`required_receipts` 含 `write_set` 条件性标注/`skeletons`，三处均受 `completion_manifest_valid` 守卫）；证据骨架准入时经 `ensure_evidence_skeletons` 统一预生成（含 `_instructions` 填写说明），verify 缺证路径与准入共用同一批骨架。同三处响应携带 `pending_context_receipts` 待加载上下文阶段与工作包（`work_package:<id>`）状态位，消灭 `action_context_missing`。失败即前置：`action_context_missing` 与缺证（exit 3）失败载荷自身携带 `pending_context_receipts` 与完整 `evidence_checklist`（骨架与清单同批），宿主未照准入指引执行时照失败载荷补齐即过，不依赖指令遵守。
- 越界重准入提示：verify 因 `write_scope_violation` 走全量重准入时响应携带 `readmission_hint`（`facts_template` 只含 `write_scope` 并集 + 可执行 `example_argv`），宿主一次重准入即过。
- `task changes-preview`：新增恒只读 action（无 `--apply`），以冻结基线对当前工作区纯函数 diff，返回 `changed_paths`/`in_scope`/`outside_scope`/`read_set_drift`，与 verify 时刻归因同源，执行前后任务 state 目录逐字节一致；`stale_evidence` 硬错误载荷新增 `stale_write_paths` 与 `actual_changed_paths` 双清单，把基线漂移压到零试探。
- `concurrent_drift_overlap` 双选项 `readmission_hint`：收窄 scope 剔除重叠路径（同时给出剔除后的 `write_scope` 与受影响时的 `read_scope`；重叠来自证据 read_set 时只能选后项），或等并发落定后不带 scope 变更全量重准入；该码只保证失败后一次重准入即过，不承诺首轮必过（唯一无确定性承诺的码，如实声明）。
- 外部审查（kimi CLI，报告 `docs/history/reviews/v1.7.3-verify-loop-fix-kimi-code-review.md`）发现修复：扩围前对同轮 supplied 证据先执行与常规 verify 同一标准的 `write_set ⊆ 实际变化路径` 硬校验（虚报失败关闭抛 `stale_evidence`、不扩围），扩展函数对 supplied 来源收据补齐受管 artifact 审计字段；`pending_context_receipts` 覆盖工作包（`work_package:<id>`）；concurrent 选项 1 补 `read_scope` 剔除；行尾宽容指纹修复 1MiB chunk 边界 CRLF 归一化；`task changes-preview` 对 legacy v1 任务与缺 `workspace_snapshot` 基线结构化失败关闭；`first_run_payload` 补 `completion_manifest_valid` 守卫，三处清单置位防护一致。
- 验收层环境宽容修复：验证命令缺失（`FileNotFoundError`）不再崩溃，失败关闭为 failed 收据 + `verification_command_unavailable` 原因码；`core.autocrlf` 等行尾转换不再触发安装副本 script_drift 红线（行尾宽容指纹）；`release sync --apply` 目标非普通文件时以 `release_write_failed` 整体拒绝，无部分写入。
- 全量测试 455 项无豁免全绿（含 V4 修复的 `test_cross_platform_task_detection`、`test_authorization_template_command` 等历史失败）；新增 30 个 `test_v173_*` 合同测试（T1–T23 + V1 回放复现 + V2 失败关闭矩阵，T19–T23 为外部审查发现修复的回归守护）；V3 影子验收脚本 `docs/history/plans/v1.7.3-v3-shadow-acceptance.py` 安装副本全链路 25 项断言通过；最小宿主流程验证脚本 `docs/history/plans/v1.7.3-minimal-host-flow-verify.py` 15 项断言通过（实证：前置清单 + declaration 实时铸证一次过 verify，声明绑定 verify 时代铸、铸后再改同路径不致 stale，write_set 虚报被 stale_evidence 精确拦下，扩展轮同一标准）。预期效果：平均 verify 轮次 2.0 → ~1.2，一次通过率 28% → ~70%，实际以 demo-app 升级后账本复核。

## 1.7.2 - 2026-08-07

- 后台治理合并快路径（声明制，不跳过任何既有校验闸门）：`background dispatch --job-status running --prepare-and-run` 单命令内顺序执行 prepare → contract_ready→dispatched 校验 → dispatched→running 校验（工件校验、绑定、attempt、工作包全集、指纹、路由合同复验原样保留），任一闸门失败停在该步并返回与分步执行相同的出口（prepare 闸门相同错误码；dispatch 闸门相同 `next_action`/`reason_code`，附加 `prepare_and_run` 与 `completed_steps`）；已 prepared 且指纹一致时复用 `already_prepared` 幂等语义跳过 prepare。资格限制：仅 `execution_route == "background_goal"` 且估算为 `change_scoped`、`raw_score < 60` 的 Job 可用，phased/oversized/direct/非 change_scoped/分数 ≥60 统一以 exit 3 `background_prepare_and_run_not_eligible` + 精确 `eligibility_reason_code`（`route_phased_oversized`/`route_not_complex_goal`/`workload_estimate_unavailable`/`estimate_not_change_scoped`/`score_not_below_60`）拒绝并记录 `transition_rejected` 事件。
- `background progress --all completed`：一次把冻结 Plan 全部工作包从合法前置态推进到 completed（`pending → in_progress → completed` 逐包连续推进、事件逐包记录，复用逐包状态机校验）；任一工作包处于非法前置态（如 blocked）即整体拒绝、不部分提交（exit 3 `background_progress_all_blocked` + 阻断清单 + `partial_commit: false`）。`--all` 与单包参数混用失败关闭。
- 实现上把 dispatch 执行体抽取为 `dispatch_background_job_status`，分步路径与合并路径共享同一份闸门代码；控制面不变量不变（Job 仍不能直写 `job.json`/`plan.json`/`progress.json`/`events.jsonl`），`knowledge` 兼容别名共享同路径同门禁，`background_direct` 行为不变。

## 1.7.1 - 2026-08-07

- 新增 `release sync [--apply] [--target-version X.Y.Z]` 单命令发版同步：检查模式（默认）扫描四处版本真源（`VERSION` 文件、`package.json` version、SKILL.md frontmatter `metadata.version`、`scripts/harness.py` 的 `VERSION` 常量，复用 `validate_project_source` 读取逻辑）并输出 JSON 差异报告（exit 0 一致 / 2 不一致 / 1 读取失败），CHANGELOG 顶部条目版本号仅作差异提示不自动生成；`--apply` 以 `VERSION` 常量为唯一真源原子写入三处受管文件（全部目标先写临时文件并校验，再统一替换，任一失败整体回滚、无部分写入），`--target-version` 与常量不一致时失败关闭（exit 2，`release_version_conflict`），一致时作为显式确认；归属不明内容（version 字段缺失/多重/frontmatter 不完整）失败关闭。
- 验收层中间产物复用：`workspace_snapshot()` 与安装副本 SHA-256 比对按（路径， 清单/内容摘要， 合同版本， target_identity）键做单次 CLI 会话内进程级缓存，跨验收层复用确定性中间产物（快照指纹、文件 SHA-256）；清单摘要漂移、合同版本或目标变化即失效重算。四层验收判定结论保持独立，fresh clone 与远端网络 I/O 不跳过。verify 响应新增有界遥测字段 `layer_reuse`（`snapshot_hits`/`snapshot_misses`/`file_hash_hits`/`file_hash_misses` 计数，不含路径以外信息）。
- self-test 的 `script_version` 检查从只查 VERSION 文件扩展为四源比对，`command_parser` 清单同步纳入 `release`。

## 1.7.0 - 2026-08-07

- 低风险任务轻量准入通道（fast_track，声明制）：facts 显式声明 `fast_track: true`（非布尔失败关闭），且路线为 direct、未命中 high gate 与安全底线 Gate、`write_scope` 全部落在文档/规则/测试路径（复用 `infer_gates_from_paths` 分类）、无 `work_packages` 时生效；任一条件不满足静默降级普通流程并在响应标注 `fast_track_denied_reason`（受控原因码 `route_not_direct`/`high_gate_present`/`scope_not_doc_like`/`has_work_packages`）。fast_track 不豁免任何 Gate 判定。
- fast_track 证据裁剪显式化：`completion_manifest` 新增 `evidence_profile`，fast_track 任务 `required_evidence_types` 收敛为最小集（`code_diff` + 声明验证命令时的 `test_run`），语义规则累加不叠加；准入与 verify 响应显式携带 `evidence_profile: "fast_track"`，禁止静默裁剪；verify 按 profile 校验，缺证据骨架按 profile 生成。证据白名单新增 `code_diff`、`test_run`。
- 运行期单向降级：verify 归因命中 `new_risk_gate` 或 `high_risk_drift` 时任务包 `fast_track` 写回 `false`、`completion_manifest` 重建为标准证据集、记录 `fast_track_downgraded` 事件与原因，响应标注 `fast_track_downgraded`；降级单向，重准入只继承任务包记录的生效值。
- `inline_note` 内联通道：fast_track 任务可在 facts 携带 ≤200 字 `inline_note` 替代独立 plan 文档，落入任务包不写 `docs/plans/`；非 fast_track 提交返回 `inline_note_ignored` 提示；超长或非字符串失败关闭。
- 耗时度量：admission（created/readmission/scope_bound_readmission）、planning（plan_frozen/plan_amendment_required）、business_action（begin/block/submit）事件补齐 `time.monotonic()` 真实 `duration_ms`（此前仅 context/verification 有真实计时）；`task status` 响应新增 `overhead_summary`（`harness_total_ms` 各阶段耗时求和、`wall_clock_ms` 首末事件墙钟、`harness_share` 占比，墙钟为 0 时 `null`），为「harness 开销 ≤ 任务总时长 1/10」提供复算口径。

## 1.6.9 - 2026-08-06

- 准入效率加固（demo-app 质量账本 `dh-20260806T173420-72df04e033` 复盘驱动，目标 harness 自身耗时 ≤ 任务总时长 1/4）：
- scope 输入防呆：`--scope` 或 facts scope 字段中形似 JSON 的值（数组/对象整体作为单个字符串）直接报 `invalid_scope_json`，附 `actual_vs_expected` 与 `suggested_fix`，不再静默污染 `allowed_scope` 引发 write_scope_violation / plan_scope_mismatch 死循环。
- 每步响应自描述：`next_step_payload` 统一携带 `contract_snapshot`（当前 `allowed_scope`/`read_scope`/`write_scope` 实际值、`plan_fields`、完成清单 `required_evidence_types`），重准入修 scope 可同时核对三字段、verify 前可一次性备齐证据，消除补证据与缺字段的额外轮次。
- `--facts` 静默忽略显性化：非 blocked/scope_changed 状态下提交 facts 时响应返回 `facts_ignored=true` 与 `facts_effective_condition` 生效条件说明。
- Windows 路径提示：`--facts` 等文件参数传入 Git Bash `/tmp` 等 POSIX 绝对路径导致文件缺失时，错误附带改用工作区相对路径的 `suggested_fix`。
- 托管操作指引同步增补：scope 单值禁 JSON、文件参数工作区相对路径、重准入三字段核对、verify 前按 manifest 备证据、planned 改方案先 `context --stage plan`。

## 1.6.8 - 2026-08-06

- 错误提示 actionable 化：`HarnessError` 新增 `suggested_fix`、`missing_items`、`actual_vs_expected` 结构化字段并随 JSON 错误输出序列化。`authorization_mismatch` 逐项列出缺失的授权动作与未覆盖的 write/git/external scope（含每项 `scope_type`、`required`、`authorized`、`hint`，git scope 给出 `.git:refs/remotes/<remote>/<branch>` 格式示例）；`stale_evidence` 列出 `declared_but_not_changed` 与 `changed_but_not_declared` 具体路径并提示 write_set 只写 git 可跟踪源码路径；证据 JSON 解析失败与非对象证据给出 `actual_vs_expected` 对比（如 "JSON list" vs "single JSON object per --evidence parameter"）。宿主可直接消费字段渲染修复指引，不再靠报错文本试错。
- 新增 `harness authorization template --task-id <id> [--output <file>]`：从任务包提取 `authorization_requirements`、allowed/git/external scope 生成可编辑授权文件模板（含 `_template_hints` 说明每个字段来源与填法），生成后可直接作为 `--authorization` 输入消费，消除手写授权 schema 的试错循环。
- 跨平台任务感知：按 write/read scope 文件后缀检测平台专属脚本（`.ps1/.bat/.cmd` → windows，`.sh/.bash/.zsh` → unix），任务包新增 `platform_scope`（`detected_platforms`、`current_platform`、`cross_platform`、`verification_layers`）；`first_run_payload` 对跨平台任务输出 `cross_platform_notice`，提示当前平台无法直接验证的目标平台及建议的分层验证策略，避免 macOS 上 PowerShell 脚本任务验证无法闭环时才发现。
- 新增 `harness task adopt --task-id <id> --outcome <summary> [--external-evidence <file>...] [--bypass-reason <reason>]`：将绕过 harness 在外部完成的非终态任务补录进账本，外部证据摄取为受管副本，任务状态转为 `complete` 且 `verification_status=adopted_external`，写入 `task_adopted` 审计事件并提示补写质量账本；终态任务与缺 `--outcome` 失败关闭。绕过不再留下永久悬置的 in-flight 任务。

## 1.6.7 - 2026-08-05

- repowiki 外部只消费知识源上限从 200 张提高到 1000 张，并可用环境变量 `DOCS_HARNESS_REPOWIKI_CARD_LIMIT` 覆盖为任意正整数；非法取值回退默认 1000。超限仍按排序截断，但不再静默：`knowledge_status` 与 `knowledge_context` 在 repowiki 模式下始终回传 `total_cards`（磁盘卡片总数）与 `truncated`（是否截断），准入降级可归因为候选集不完整而非知识缺失；未截断时 `truncated=false`、`total_cards` 等于 `features`，既有消费者只增字段不改语义。

## 1.6.6 - 2026-08-05

- 支持 `.qoder/repowiki` 外部只消费知识源：项目存在 `.qoder/repowiki/knowledge/<locale>/` 知识卡时，`knowledge_status` 返回 `ready` 并带 `source="repowiki"`，知识交接 mode 为 `external_consume_only`；不创建 `docs/` 骨架与 `knowledge-map.json`，不再自动声明 `feature_knowledge_incremental_sync`/`adr_changelog_todo_review` 交付物，增量 Job 创建短路、`knowledge bootstrap` 以 `knowledge_external_consume_only` 失败关闭。任务准入按任务文本与 scope 命中知识卡 frontmatter 的 `name`/`scope` 选卡作为上下文（`knowledge_context.source="repowiki"`，纯标准库定向解析 frontmatter，上限 200 张）；命中即 `context_quality=complete`，未命中沿用 `unresolved` 降级语义。知识交付不参与 `clone_ready` 判定（`.qoder` 常被 gitignore）。

## 1.6.5 - 2026-08-05

- Gate 分类改由宿主语义判断：facts 新增 `gate_assessment`（`gates` + 500 字符内非空 `rationale`）权威声明，声明即全部，非安全 Gate 不再做任务关键词与 scope 路径推断，简单任务不再被宽泛关键词拖入重流程；`security-sensitive`、`destructive-data`、`release-external` 安全底线 Gate 仍由控制器确定性强制并入（文本触发使用底线专用精确词表并带否定守卫，「不要部署」「删除注释」不命中）并记入 `gate_decision.floor_added`；准入响应与 task-package 新增 `gate_decision` 审计字段（`mode`/`declared_gates`/`rationale`/`floor_added`）；未声明时回退关键词推断，行为与旧版一致；任务中途基于实际变更路径的 Gate 绊线与增量/完整重新准入不受影响。

- write_scope 内未归因写入默认由控制器自动归因：合同稳定且唯一阻断是 `unattributed_drift_overlap` 时，控制器代铸 `workspace_attribution` 收据（producer `("docs-harness", "auto_attribution")`）索引留痕、记录 `auto_attribution` 事件并继续本次 verify，响应新增 `auto_attributed_paths`；项目配置 `verification.auto_attribute_in_scope=false` 恢复 `provide_evidence` 补证据行为。范围之外的写入、其他阻断与高风险 Gate 处理不变。
- 新增 `docs-harness/evidence-declaration/v1` 证据声明草案：宿主只声明 `type`/`write_set`/`changed_paths`/`read_set`/`concurrent_drift`/`conclusion`，`task_id`、`target_identity`、`package_fingerprint`、`cwd`、起止时间、`ttl`、digest 与 `read_set` 指纹全部由控制器代铸（producer `("docs-harness", "host_declaration")`），代铸后按完整 v2 收据同等校验索引；完整 `evidence-receipt/v2` 继续接受，缺 `type`、未知 `type`、越界路径失败关闭。
- git_sync 远端漂移重新准入继承已落盘同步范围：用 `git diff --name-status 旧HEAD 新HEAD`（unborn 时对空树）算出 pull 已落盘文件记入 `git_sync_landed_scope`（跨多次漂移累积）并并入 `write_scope`，归因时与 `git_sync_scope` 同等自动认领；diff 之外的杂散写入依旧阻断。
- git 漂移重新准入在旧方案指纹有效且方案合同除范围字段外逐字段相等时直接继承已冻结方案，`run --task-id` 单命令回到 `ready_planned`，省掉 context 与 run --plan 两轮。
- `controlled_refs_namespace` 自动包含 `.git:refs/remotes/<remote>/HEAD`，`origin/HEAD` 的创建或更新不再误判为 `git_ref_scope_violation`。
- 安装交付判定改用 git 自身比较（`git diff --quiet HEAD`）：`core.autocrlf=true` 等行尾转换配置下仅行尾差异不再让 `project check` 永远停在 `pending_commit`。

## 1.6.4 - 2026-08-04

- 关闭“增量 Gate + 授权收据 + delta context”下一轮 verify 再次失效的循环：授权合同指纹未变时通过 `authorization-adoption/v1` 记录受控继承，证据同轮复用；每次 verify（含失败）都写入有界 `verification_attempt` 事件，`readmission_count` 纳入增量 Gate 重新准入；`changed_paths=[]` 不再创建知识增量与治理 Job。
- 正式计划只冻结一次：范围绑定后在同一事务中重新校验并采用原计划；只缺新增字段时通过 `contract_delta`/`complete_plan_delta` 补丁完成，补丁不得修改已冻结字段或 scope；测试 Gate 单独新增不要求计划补写；上下文正文按内容寻址跨 stage 复用，stage 确认收据单独生成。
- 受管 artifact store（`artifacts/plans|authorizations|evidence|verification`）：计划、授权、证据摄取为受管副本，调用者临时文件删除后继续有效；证据新鲜度与授权有效性优先校验受管副本指纹。
- 验证命令改为逐项执行与复用：每条命令独立计算输入指纹（排除 volatile 项的完整工作区快照）、命令前后快照与写入分类；通过的命令写入 `verification-command-receipt/v1` 收据（绑定 task、target、argv digest、cwd、输入指纹、合同摘要与 TTL），补证或重试时命中收据不重跑，只重跑失败或输入失效的命令；阻断写入只翻转当事命令，新建 volatile 副产物保持可见；项目配置 `verification.command_cache_enabled=false` 可整体关闭缓存并回退为逐命令执行。
- verify 结果由“补证或完整重新准入”二分法改为五级分类：`provide_evidence`、`refresh_evidence`、`retry_verification`、`incremental_admission`、`full_readmission`；允许范围内缺 write-set 归因降级为补归因收据（不增加 package revision），read-set 漂移只失效引用该路径的证据；越界写入、高风险 Gate、规则或授权合同变化、远端漂移仍完整重新准入。
- 首次 `run` 计算活动任务幂等键（target、任务、facts 与初始工作区快照）：相同键的非终态任务默认复用并返回当前状态，终态与 blocked 任务不复用；`--new-task` 强制创建独立任务。
- change-scoped 工作量估算保留 project-wide 规模上下文，但去重与 `source_fingerprint` 只绑定变化路径、选中功能、交付物与解析后写入范围的文件指纹，无关项目文件变化不再改变后台 Job 幂等键。
- `npm test` 脚本去掉 Windows cmd 不剥离的单引号模式参数，修复 Windows 上 `npm test` 发现 0 个测试的问题。

## 1.6.3 - 2026-08-04

- 路径 Gate 推导识别 `*.test.*`、`*.spec.*` 与中文“测试文件”范围描述，减少直到最终 `verify` 才发现 `testing-acceptance` 的情况。
- `verify` 晚发现仅追加、且不改变执行路线、授权、范围、方案字段或阻断交付物的 Gate 时，由控制器原子执行增量准入；同轮已验证收据写入来源指纹和继承记录后复用，只加载新增上下文，不再要求完整 `run` 和重新生成相同证据。产品、架构、安全、数据破坏、外部发布、前端设计、extended 路线及任何合同变化仍完整重新准入。
- `verify` 的本地验证命令工作区写入检查区分交付写入与验证期间新建的已知临时副产物：`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.tox`、`.nox`、`.hypothesis`、`.cache`、`.nyc_output`、`htmlcov` 等缓存目录，`.pyc|.pyo|.tmp|.temp|.swp|.bak|.log` 后缀，`.coverage`（含并行分片）、`.DS_Store`、`Thumbs.db`、`.eslintcache` 与编辑器临时文件不再把通过的命令翻转为 `verification_command_workspace_write`；同名已有文件被修改或删除仍失败关闭。
- 验证命令结果新增 `volatile_write_set` 字段，被容忍的临时写入保持可见；交付路径的真实写入仍然失败关闭并只列出阻断路径。
- 项目配置新增 `verification.volatile_paths` glob 白名单，允许项目声明额外可容忍的验证副产物；模式必须位于工作区内并带固定根目录，`*|**` 等全局模式失败关闭；`project upgrade` preserve-and-merge 该配置。
- npm 打包显式排除 Python bytecode、`__pycache__` 与本地 tgz，验证缓存不会进入发布包。

## 1.6.2 - 2026-08-04

- 新增 `docs-harness/document-routes/v1`：统一解析 Architecture、Changelog、TODO、ADR 与 Review 真源，显式合法配置优先，自动探测仅接受受控范围内的唯一可信候选。
- `delivery_governance` Job 的估算、读写范围、锁和运行时复验统一绑定路由合同；缺失、多候选、非法配置形成零写权限 `needs_user_input` Job，父任务完成事实保持不变。
- 治理 Job 使用稳定 `route_base_key` 去重；路由变化通过独立指纹检测，prepare、dispatch、verify 在目标漂移时失败关闭。
- 缺少路由合同的旧治理 Job 只读可见，仅允许宿主停止后显式取消并 route repair；迁移不合并旧 scope，也不消耗原有执行重试预算。
- `project check`、`project upgrade` 与 `rollback-check` 增加路由配置、在途 Job 和混合版本边界；安装升级 preserve-and-merge 合法 `document_routes`，不创建 canonical 文档。

## 1.6.1 - 2026-08-04

- 新增 `background prepare|progress`：复杂路线的 revision 2 Plan/Progress 由 Harness CLI 确定性生成、原子维护，宿主不再直接写 Runtime 控制文件。
- `contract_ready → dispatched` 与 `dispatched → running` 均校验工件绑定、attempt、工作包全集和文件指纹；`knowledge dispatch` 兼容别名不再拥有复杂路线旁路。
- `background verify` 把最终工作包进度纳入成功证据；retry/rebase 归档旧 attempt 工件、清空引用，显式 `prepare --repair` 才能修复部分、无效、冲突或被篡改的工件。
- 后台事件统一为脱敏有界字段，重复拒绝幂等去重；终态摘要按 `(job_id, attempt, status)` 记录，prune 只接受当前最新 attempt 的终态摘要。
- 后台业务写入范围明确排除 `.git/**`、`.docs-harness/**` 和实际 Runtime；Git 与非 Git 控制面路径仅由 Harness 解析和写入。
- 工作量评估新增 `project_wide|change_scoped` 基础。bootstrap 保持项目级估算，知识增量与交付治理按实际变化面估算，同时保留原 `source_fingerprint` 与 Job 幂等键语义。

## 1.6.0 - 2026-08-04

- `project init|upgrade` 统一返回知识交接合同：`already_ready|bootstrap_new|bootstrap_in_progress|audit_existing`；已有文档保持零知识内容写入，无文档旧项目升级会幂等创建单一 bootstrap。
- `background_deliverables` 成为 `verify` 的唯一后台派发真源；未声明时返回 `not_required`，无实际写入时返回 `no_write_no_sync`，知识未 ready 且无 bootstrap 时返回 `action_required`。
- 后台合同升级为 `docs-harness/background-job/v2`，新增 `may_spawn_child_jobs=false`、完整 bootstrap 依赖结果分流和 upgrade 时的在途 v1 幂等迁移；`background status` 保持只读。
- 所有知识 Job 只有在控制器复算 `knowledge_status=ready` 后才能以 `updated|no_change` 完成；候选地图先纯读取复算，partial 时不落盘知识地图。
- 任务包新增 `deferred_intents` 与 `intent_boundary_reason_codes`；未来动作和完成体不再提升当前任务变更面，英文短词、工具名与路径 Gate 改为单词/路径段边界匹配。
- 知识审查与工作量评估共享库存过滤器，排除运行产物、生成目录、敏感路径、不可读二进制与打包资产；同意、拒绝和 assessment 绑定过滤后库存指纹，并返回分类排除摘要。
- `project check` 对超时非终态后台 Job 返回 action-required yellow 提醒；源码回归新增 bootstrap、upgrade、派发、分类、库存与候选复算场景。

## 1.5.0 - 2026-08-04

- 任务准入升级到 `task-package/v2`：先编译 `query|audit|git_inspect|git_fetch|git_sync|modify|external_write`，再按混合意图最高变更面和风险 Gate 决定路线。
- 拆分 `read_scope|write_scope|git_scope|external_scope`；只读任务默认 `ready_direct + read_only + write_scope=[]`，自然语言范围失败关闭。
- `git_fetch|git_sync` 新增脱敏 `git_state_snapshot`、自动同步范围、远端 OID/refs/HEAD/索引/工作区预后检及 LFS/Submodule、脏范围和远端漂移阻断。
- 验收区分 `task_write_set|read_set|concurrent_drift|unattributed_drift`；无关漂移只告警，重叠或高风险漂移重新准入。
- 新任务只接受绑定 task、target、package、producer、时效和读写集合的 `evidence-receipt/v2`；验证命令使用白名单 `produces` 并生成脱敏 v2 收据。
- 上下文升级到 `context-receipt/v2`，按 task/target/stage/compiler/content set 复用；`run` 前置返回带指纹的 `completion_manifest`。
- 任务事件升级到有界、脱敏 `event/v2`；新增 `task status|migrate` 事务迁移与 `project rollback-check`，迁移中断按全对象备份恢复，旧控制器遇 v2 失败关闭。

## 1.4.1 - 2026-08-04

- `project init|diff|upgrade|check` 使用来源包版本真源，确定性维护 `AGENTS.md` 和 `docs/INDEX.md` 的 Docs Harness 受管版本区块。
- upgrade preview 显式返回 `from_version`、`to_version`、`manual_migrations` 和 `apply_completion_possible`，重复 apply 保持幂等。
- 旧知识索引仅自动迁移完全匹配白名单的版本行；归属不明的引用保持不变并返回 `needs_manual_migration`。
- 来源包的 `VERSION`、控制器常量、技能元数据和 `package.json` 版本不一致时使用 `source_version_inconsistent` 失败关闭。

## 1.4.0 - 2026-08-03

- 将父任务交付与非阻塞文档治理拆为独立状态通道；`verify` 先原子写入父任务 `complete`，再返回最小交付回执和一个或多个后台 Job。
- 新增文档交付分类，显式输出 `blocking_deliverables` 与 `background_deliverables`，用户指定文档、控制要求和必要验收不能被降级到后台。
- 新增有界工作量评估 `docs-harness/workload-estimate/v1`，按 simple、complex、oversized 路由到 `background_direct`、`background_goal`、`background_goal_phased`，硬升级保留原始分数与原因。
- 项目配置升级到 `docs-harness/project-config/v4`；新项目安装创建异步 `knowledge_bootstrap` 合同并立即返回，已有文档继续保持零内容写入和指纹绑定的同意边界。
- 知识缺失、构建中、失败或隔离改为 `context_quality=degraded`，不再单独阻断业务准入；控制规则、授权、安全、范围和必要证据继续失败关闭。
- 统一知识初始化、知识增量、交付治理和严重跟进为 `docs-harness/background-job/v1`，增加父任务不可变约束、目标合同、宿主能力合同、最大重试、完整状态机、范围/符号链接检查和终态摘要索引。
- 复杂后台路线进入 `running` 前强制校验绑定当前 Job 的正式方案与持久化进度，防止仅声明目标路线却绕过目标治理。
- 初始化运行期间的知识增量进入 `waiting_for_bootstrap_merge`；初始化完成或失败后废弃旧基线并基于当前工作区重新调度，禁止重放旧文本补丁。
- 后台重大发现进入 `completed_with_finding`，幂等创建绑定父任务与父 Job 的 `critical_followup`，不回滚父任务。
- 新增 `background estimate/list/status/dispatch/verify/retry/prune`；v1.3 `knowledge job-status/dispatch/verify/retry` 保留为带弃用提示的兼容别名。
- Runtime 迁移到 `background/estimates|jobs|locks|index.jsonl`；`prune` 缺省 dry-run，只有显式 `--apply` 才删除已终结、已索引且不含严重发现的 Job。

## 1.3.0 - 2026-08-03

- 新增按功能组织的 L2 项目知识库：`docs/features/<feature-id>/` 分别维护产品、研发、测试、设计事实，`docs/shared/` 维护跨功能架构、安全、设计系统和测试策略。
- 安装时审查知识库状态：项目没有 `docs/` 时创建骨架并返回 `needs_bootstrap`；已有 `docs/` 时不改写文档并返回 `needs_audit`，文档不完整时必须先获得用户同意。
- 新增 `knowledge status/audit/update/verify/job-status/dispatch/retry` 命令，以及知识地图、审查结论、用户授权和后台 Job 的版本化合同。
- Gate 根据任务功能与类别动态加载知识；无法解析既有功能或缺少必需类别时失败关闭，明确的新功能任务使用受控豁免模式。
- 主任务验收完成后先落盘 `control_status=complete`，再创建并返回幂等后台调度合同；合同创建异常降级为 `dispatch_failed`，支持子智能体的宿主负责异步派发，后台结果不阻塞、回滚或改写主任务完成状态。
- 后台知识 Job 增加父任务稳定去重、防递归、功能级/公共层/目录级互斥锁、知识库基线、脏文档与越界写入保护、失败降级与显式重试。
- Git 交付检查新增知识库清单与 `knowledge_delivery_status`；整体 `clone_ready=true` 同时要求控制器和完整知识库进入当前 HEAD。

## 1.2.0 - 2026-08-03

- 新增人工触发的个人本地质量账本：`ledger add` 保存一次性任务快照，`ledger read` 供后续智能体按任务编号或关键词读取。
- Git 项目把记录写入 `<git-dir>/docs-harness/quality-ledger/records/`；非 Git 项目写入 `.docs-harness/quality-ledger/records/`，且不参与工作区冻结、Git 交付或 clone-ready 判断。
- 质量复盘只接受有界、脱敏、字段白名单的 JSON 文件；任务状态、当前任务包版本、范围、Gate 和证据类型由控制器提取，智能体不能覆盖。
- 每个 `task-id` 只保存一条不可变快照；相同内容幂等返回 `already_recorded`，不同内容返回 `record_conflict` 且不覆盖历史。
- 项目初始化不创建空账本，升级与 `project uninstall --purge-runtime` 均保留个人质量记录。

## 1.1.4 - 2026-08-03

- `run` 与 plan context 共享动态方案合同；初始范围为空时骨架自动要求“执行范围”。
- 方案首次绑定范围后完整重跑 Gate、规则、方案字段和验收要求，以新任务包版本继续原任务。
- `--facts`、`--plan`、`--authorization`、`--evidence` 统一使用安全文件加载合同，内联或无效输入返回脱敏结构化错误。
- 带 `next_action` 的响应统一返回 `reason_code`、`next_command_argv` 和适用的 `artifact_ref`，减少重复任务和命令推导。

## 1.1.3 - 2026-08-03

- Git 项目安装前检查控制器、受管入口、配置和逐规则文件；未跟踪且被忽略时零写入并返回 `git_delivery_ignored`。
- `project init/upgrade/check` 区分本地运行健康与当前 HEAD 交付状态；必需文件未进入 HEAD 时返回 `needs_delivery`，不再误报新 clone 可用。
- 增加真实 Git 提交与新 clone 回归，验证配置、规则快照和任务规则路由能够跨工作副本交付。

## 1.1.2 - 2026-08-03

- 保留任务首次创建的工作区快照作为不可变验收基线，重新准入不再把既有改动吸收到新冻结点。
- 工作区冻结纳入 `.docs-harness/config.json` 与规则快照，仅排除非 Git 项目的 `.docs-harness/runs/`。
- 正式方案与任务包执行范围不一致时返回“重新准入”，不再静默忽略方案范围。
- 目标项目内执行 `project init/upgrade/diff` 时明确返回 `invalid_source`；生命周期变更必须从来源包发起。
- 非 Git 快照超过 4096 个文件时失败关闭，且不留下半初始化任务状态。

## 1.1.1 - 2026-08-03

- 修复 `run` 在规则目录缺失或没有合法 active 规则时仍以空规则准入的问题，统一为失败关闭。
- `project check` 新增 Git 交付检查：配置或规则快照被 `.gitignore` 排除时返回 red。
- 明确 Git 项目只把运行状态写入 Git 内部目录，`.docs-harness/config.json` 与规则快照必须进入版本控制面。

## 1.1.0 - 2026-08-02

- 激活 8 条通用规则，覆盖 API、文档、安全、发布、范围变化、测试、UI 和 Windows PowerShell。
- 项目安装改为携带仓库内规则快照，移除配置中的绝对源码路径。
- 规则目录缺失、快照漂移或 active 规则为空时失败关闭。
- 项目配置升级为 `docs-harness/project-config/v2`。
- Git 项目的工作区冻结只纳入已跟踪和未忽略文件，避免构建产物、依赖缓存等忽略内容误触发范围重新准入；非 Git 项目保留有界目录快照。

## 1.0.0 - 2026-08-02

- 建立独立 Docs Harness 技能、任务控制器和 Harness Home。
- 实现 direct、planned、extended 三种执行路线和六种准入状态。
- 实现任务包、上下文回执、授权回执、复杂任务进度、证据索引和同源验收。
- 实现 Git/非 Git 独立运行状态目录。
- 实现项目 init、upgrade、uninstall、check、diff 和 self-test。
- 建立通用规则文档骨架；规则正文保持为空，运行时使用 `rules=[]`。
