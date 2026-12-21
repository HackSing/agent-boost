# Agent Boost

**面向 AI 编程 Agent 的提速、Token 降本、系统化根因排查与工程治理一体化底座。**

[English](README.md) · [简体中文](README.zh-CN.md)

**Agent Boost**（`https://github.com/HackSing/agent-boost`）在同一合仓中整合两套互补能力，服务 **Google Antigravity**、**OpenAI Codex**、**Claude Code**、**DeepSeek Harness**、**`pi` / `oh-my-pi`**、**Orca**、**Qoder** 与 **ZCode** 等多 Agent 工作台：

- **[`agent-fast`](packages/agent-fast/README.zh-CN.md)** — 多宿主延迟与 Token 加速、按宿主裁剪的 MCP / 原生插件 / CLI 下发、工作树隔离快照缓存与会话用量遥测（`doctor --dsh-usage`、`doctor --orca`）。
- **[`docs-harness`](packages/docs-harness/README.md)** — 系统化根因优先排查工作流、防治标 Stop Hook，以及面向 Plan / Knowledge / Acceptance / ADR 资产的轻量工程治理。

> **命名与向后兼容说明**：**Agent Boost** 为对外统一品牌与仓库名（`HackSing/agent-boost`）。为保障既有安装、宿主集成与脚本向后兼容，内部包名（`agent-fast`、`docs-harness`）、CLI 命令（`agent-fast`、`agent-fast-mcp`、`scripts/harness.py`）、MCP 服务与工具前缀、宿主配置标记、插件路径及环境变量均保持原有 `agent-fast` / `docs-harness` 命名不变。

---

## 仓库模块与交付边界

根目录提供可选宿主管理与只读诊断入口并编排本地开发与 CI，设为 `private`。各包独立版本、独立安装，无 npm workspaces 或联合发布。

| 源码与使用说明 | 导入提交 | 交付边界 |
| --- | --- | --- |
| [Agent Fast](packages/agent-fast/README.zh-CN.md)（[English](packages/agent-fast/README.md)）`0.1.1` | `92c53a3092c2a9e4ebb5f3e229f7e253f1f9572b` | 独立 npm 包，保留 [MIT](packages/agent-fast/LICENSE) 和 [NOTICE](packages/agent-fast/NOTICE) |
| [Docs Harness](packages/docs-harness/README.md) `2.46.5` | `b224e9904ba9ffa8d4a489ba8cf7d6bcf3f79eb5` | 源码分发包（`package.json` 保留 `private: true`），采用 [MIT](packages/docs-harness/LICENSE) 开源许可 |

本仓库采用 [MIT License](LICENSE) 开源，第三方署名见 [NOTICE](NOTICE)。不要直接发布根目录或 Docs Harness 到 npm。

## 快速开始（源码检出）

```bash
git clone https://github.com/HackSing/agent-boost.git
cd agent-boost
npm ci --prefix packages/agent-fast
npm run build
```

## 从旧版 Agent Fast 根目录升级

旧检出（如 `c29cb7c`）的根 `dist/` 可能仍在运行。它现在被 Git 忽略，根构建会提示并保留它。更新前暂停宿主，备份旧检出（含未跟踪的构建产物）、链接目标、宿主配置与插件，记下安装选项。建议并排保留旧检出，给新版选择长期固定路径。

在新合仓根执行以下命令。根目录没有 Fast 锁文件或 bin，直接 `npm ci` 会失败，根 `npm link` 即使成功也不会切换旧命令。更新检出不影响已安装的 registry 包。

```bash
npm ci --prefix packages/agent-fast && npm run build
# 构建成功后继续
fast="$(pwd -P)/packages/agent-fast"
node "$fast/dist/agent-fast.mjs" --version
(cd "$fast" && npm link)  # 仅原 npm link 用户执行
type -a agent-fast agent-fast-mcp
agent-fast --version
```

使用链接时，检查 `ls -l "$(npm prefix -g)/bin/"{agent-fast,agent-fast-mcp}` 和 PATH 优先级。CLI 版本应与子包一致（当前 0.1.1）。旧 pi 垫片可能排在前面，迁移期间用上面的绝对路径。自写脚本中的根 `dist/` 改指 `packages/agent-fast/dist/`，保留原业务工作目录。

旧单包用户继续用单包入口，根统一安装器不会自动接管。以下以 Codex 为例，先按原配置修改宿主列表、profile、DSH 传输等选项，检查预览和冲突后再执行写入。

```bash
opts=(--targets codex --profile default)
node "$fast/dist/agent-fast.mjs" install "${opts[@]}" --dry-run
# 仅在确认计划后执行
node "$fast/dist/agent-fast.mjs" install "${opts[@]}"
node "$fast/dist/agent-fast.mjs" doctor
```

检查 Codex、Claude 的 MCP 和 Hook 绝对路径及 pi 垫片和扩展，手工配置需自行改指新目录。DSH 原生插件和 Antigravity 的副本也需重装才会刷新。重启宿主，复核信任、MCP 握手与 Hook，再决定是否归档旧文件。

回退时暂停宿主，将旧检出和配套产物恢复到原路径。需要重建时在旧根执行 `npm ci && npm run build`，原链接用户再在旧根执行 `npm link`。恢复备份的宿主配置、插件和垫片，复查路径和版本后重启验证。根安装器的事务回滚不适用于单包安装。

维护者可在含旧提交的 POSIX 完整检出中运行 `python3 -IBS integration/fast-cutover.py "$cache"`。将 `cache` 设为已备齐新旧两版依赖的离线 npm 缓存目录。测试在临时克隆、独立 HOME 和 npm prefix 中验证当前已提交的 HEAD、旧产物保留、链接切换和 MCP 握手。

## 下游项目登记与 Docs Harness 用量报表

两个根目录工具均为零依赖独立入口，仅手动调用，不注入会话。清单保存在 `$HOME/.agent-fast-downstreams/projects.json`（私有权限 `0600`，默认为空，不做自动发现）。

```sh
npm run --silent downstream -- add my-app --path /absolute/path/to/repo --group core
npm run --silent downstream -- list
npm run --silent downstream -- status --group core
npm run --silent downstream -- remove my-app

npm run --silent metrics -- overview --days 30
npm run --silent metrics -- project my-app --from 2026-12-01 --to 2026-12-31 --json
npm run --silent metrics -- hosts --days 1 --json
```

`metrics` 只读汇总已登记项目的 `.docs-harness/usage/YYYY-MM.jsonl`（`docs-harness/usage-event/v1`），输出命令分布、退出码、耗时中位/P95、资产检查通过率及告警/命中比例。`--json` 默认将项目匿名化为 `P1`、`P2`……，需要原名时显式加 `--include-names`。新增的 `hosts` 子命令支持在 Windows/macOS/Linux 分层只读汇总 Antigravity（缺少 `Workspace:` 标记的会话单列为 `(未归属项目)`）、Codex（Node 24+ 优先直读 SQLite，否则回退会话 JSONL）、Orca、Agent Fast Windows 本地匿名计数、Docs Harness（默认读登记清单，显式传 `--scan-dir ABS` 才扫描指定目录）与全局钩子日志。

Windows 下 `agent-fast stats` 复用既有 `measure.ts` 统一埋点，**默认关闭**：可通过 `agent-fast stats enable | pause | clear | doctor | today | weekly [--json]` 显式启停与查看（数据位于 `%LOCALAPPDATA%\agent-fast\stats-v1\YYYY-MM.jsonl`，仅记匿名数字，不记路径、命令或参数；日常上下文注入与日志折叠回取在 Windows 未启用，相关字节差保持 `null`）。运行 `npm run test:registry && npm run test:metrics` 可执行对应单测。

## 只读诊断

在可信合仓根目录运行。完整检查建议使用 Node 24 和 Python 3.12，先按[从根目录验证](#从根目录验证)安装依赖并构建。诊断仅在手动调用时运行，不注入会话。它不安装、不修复，也不接受安装器的参数。

```sh
node diagnostics/cli.mjs --target "$(pwd -P)"
npm run --silent diagnose -- --target "$(pwd -P)" --query "发布流程" --json
sandbox="$(mktemp -d)"
node diagnostics/cli.mjs --target "$(pwd -P)" --host codex --home "$sandbox" --json
```

默认只查项目快照和文档资产。仅传入非空 `--query` 时检索知识，查询限 4096 UTF-8 字节。仅成对传入 `--host codex --home ABS` 时检查指定目录下的宿主证据，示例使用空的临时主目录。目录须为已存在的绝对路径，拒绝根目录、包含系统临时区的目录、上级跳转和链接，macOS 系统临时目录别名除外。检查期间请勿并发替换目录或文件。

诊断范围有限，即使所有命令都执行成功，也请查看降级提示。只在可信 POSIX 合仓检出中启动，勿从待查项目加载控制器。

| 组件 | 检查范围和限制 |
| --- | --- |
| snapshot | 把根目录常见目录与清单名称映射为空目录、空文件或空对象，在隔离副本运行 Fast 无缓存快照。最多浏览 128 个目录项，补充至多 8 个匿名条目。不读项目文件内容、不读取 Git 状态，不能推断真实依赖或命令。 |
| host | 仅支持 Codex。检查根安装器账本、配置文件存在性与基本语法。不启动宿主，不验证信任、加载或运行状态。 |
| assets | 需要 `.docs-harness/config.json`。检查 Plan、Knowledge、Acceptance、ADR、交叉关系和 AGENTS.md 预算。使用非严格快速模式，跳过 Git、源码符号和提交时效检查、脚本卫生及结构检查。逐个校验 docs/runtime-verification 下的证据包，离线时无法确认历史豁免，按当前 UI 规则检查截图和视觉审查字段。隔离 Python 检查图片头和尺寸等信息，不做完整像素分析。每类违规或提示最多取前 40 条做脱敏归类。完整源码治理另用 `npm run assets`。 |
| knowledge | 同样要求 Harness 项目。优先查受管知识，再查 docs 下不超过 512000 字节的 Markdown、文本、JSON，普通文档检索排除索引、历史、方案、受管知识、验收和评审目录。禁用 Git 后可能命中未跟踪及忽略文件。只给至多 5 个相对引用（普通文档带行号）、冲突和省略数，不给正文。文件名可能含敏感信息，分享前请检查。 |

Docs 仅从 PATH 明确列出的系统位置（`/usr/bin`、`/usr/local/bin`、`/opt/homebrew/bin`，按此顺序）选择 Python 3.9+，忽略项目虚拟环境。缺 Python 或缺 Fast 构建时另一侧仍执行。非 Harness 项目跳过文档检查，原因是 `not_harness`。

默认文本列出已请求项和去重后的提示数量。加 `--json` 获取版本 1 的报告，`components` 固定含 `snapshot`、`host`、`assets` 和 `knowledge`。各项记录来源 `source`、状态 `status`、实际退出码 `exitCode`（无则为 null）、截断标志 `truncated`、去重提示 `warnings` 和证据 `data`。各项预算为 10 秒、65536 字节。输出超限、快照正文截断或资产提示与违规超出归类上限时标记 `truncated`，该项按失败处理，保留可用的部分证据和原退出码。分享报告前请复核项目内容。

根目录采样封顶（`snapshot_capped`）、查询条数或字符预算限制（`knowledge_limited`）和不安全路径省略（`knowledge_refs_redacted`）仅作提示。此时组件仍可为 `ok`，`truncated` 为 false，整体降级。知识项的 `data.omitted` 合计查询省略数和隐藏的引用数。普通文件 `design-tokens.md` 可返回，父路径仍受检查，连续 32 位字母数字等疑似凭据仍隐藏。

- 退出 0 表示整体 `ok` 或 `degraded`。未请求项为 `skipped`，匿名采样和快速检查本身带有限制提示，正常运行通常为 `degraded`。有提示或部分依赖不可用（`unavailable`）时标为降级，请检查具体组件。
- 退出 1 表示整体 `error`。任一项失败（`error`）、超时（`timeout`）、JSON 无效（`invalid_json`）或没有任何成功项时，仍保留其他组件的证据。
- 退出 2 表示参数或路径无效。用 `node diagnostics/cli.mjs --help` 查看用法。

构建后用 `npm run test:diagnostics` 顺序执行诊断单测和[独立黑盒验收](integration/diagnostics/README.md)。入口不启用 [静态契约草案](contracts/README.md)，两个独立包无需引入对方。

## 可选的用户级宿主管理

在本机 POSIX 环境的完整可信检出中准备 Node 20+、npm 和 Python 3.9+。先构建 Fast 运行文件及离线规划工具，保留 Docs Harness 的 scripts 目录。安装后不要移动检出目录或删除 dist，部分宿主会从这里启动 Fast。两个单包入口仍可独立使用。项目 init 和 upgrade 不调用根管理器，只更新项目可向 Harness 传 `--host skip`。

```sh
npm ci --prefix packages/agent-fast
npm run build
node installer/cli.mjs --help
sandbox="$(mktemp -d)" && node installer/cli.mjs install --host codex --module both --home "$sandbox" --json
```

最后一条仅预览临时目录的变更。默认目标是当前用户主目录。用 `--home ABS` 可指定自己拥有的现存绝对目录，拒绝根目录、上级跳转和链接目录。DSH 固定使用目标目录下的 .dsh。每次必须选一个宿主和一个模块范围，回滚除外。

| 宿主 | 可选模块 |
| --- | --- |
| `codex`、`claude`、`dsh`、`antigravity` | `fast`、`docs`、`both` |
| `pi` | `fast` |
| `qoder`、`zcode` | `docs` |

以下命令都只读。确认路径后，在安装、卸载或回滚命令末尾加 `--apply` 才会写入。回滚使用同一主目录和已应用事务返回的 UUID。使用 npm 时加 `--silent` 获取纯 JSON。

```sh
npm run --silent host -- doctor --host codex --module both --json
node installer/cli.mjs install --host codex --module both --json
node installer/cli.mjs uninstall --host codex --module fast
node installer/cli.mjs rollback --id "$TRANSACTION_ID"
```

- `doctor` 检查本地账本及代表性文件。`managed` 列出所选范围内由根管理器管理的模块。`present` 仅指文件存在。信任状态为 `unverified`，加载状态为 `not_queried`，运行状态为 `untested`。需在宿主内确认信任和加载并实测功能。默认保留显式禁用，不下载插件。
- 所有命令支持 `--json`，包含 `ok`、`action`、`applied`、`changes`。变更列出相对路径和类型，成功写入另有 `id`。退出码 0 表示命令成功，2 表示输入无效，1 表示操作失败。遇到旧版冲突先备份并用原安装器处理，不会自动迁移或接管已有独立脚本。
- `both` 在一个事务中先规划 Fast 再规划 Docs。部分卸载会从原件重放剩余模块，多个受管宿主共用的 Stop 脚本保留到最后一个引用移除。受管文件内容或权限被修改时拒绝写入。撤销卸载要求归属和计划仍能重放。回滚允许保留空目录和含敏感备份的私有账本 `~/.agent-fast-installer`，请勿分享或删除。中断恢复、回环锁和并发限制见[事务说明](installer/transaction.md)。
- 构建后运行 `npm run test:installer` 和 `npm run test:host-lifecycle`，后者包含[七宿主黑盒验收](integration/host-lifecycle/README.md)。

### 从 agy-fast 切换到 Agent Fast

关闭 Antigravity，先备份配置。以下示例预览切换并同时规划 Docs。只选加速器可将 `both` 改成 `fast`。核对路径和警告后，给相同命令加 `--apply`，保存返回的事务 ID。

```sh
node installer/cli.mjs install --host antigravity --module both --replace-agy-fast --json
node installer/cli.mjs uninstall --host antigravity --module fast
node installer/cli.mjs rollback --id "$TRANSACTION_ID"
```

- 未明确选择时，检测到可能启用的 agy-fast 会停止 Fast 安装。仅装 Docs 不切换插件。没有旧插件时可沿用普通安装。
- 预览和安装均离线核验插件的清单、规则、MCP、SessionStart 及两个运行文件。运行文件必须与独立可信的本地构建逐字节相同。拒绝额外文件、链接和未知目录。个人规则另行校验，不属于受审代码。回滚若需重新部署旧版，须在与该版本匹配的可信检出和构建下执行。
- 显式切换会在 `~/.gemini/config` 下核对 `config.json` 和 `plugins/config.json`，在主配置和已有的相关插件条目中禁用旧侧并启用新侧，保留其他字段。两处启用值不一致、格式不明或另有 Fast MCP、SessionStart 注册时，请先备份并核实宿主实际读取的配置。根安装器不运行插件或 agy 命令。
- 原插件及其 `rules/AGENTS.local.md` 留在原处。完整匹配已知 Docs 模板的内容不复制。其余手写规则按原字节复制到新插件同名文件，目标已有不同内容时停止。请在启动前核对旧工具名和个人指令。受管文件有后改时，先另存修改，再还原安装时版本重试。
- 可用同一显式命令升级根安装器管理的 Fast。旧版路由只认完整匹配的内容。选 `both` 还会补齐 Docs 的 `rules/docs-harness-workflow.md`，同名自定义文件会阻止写入。卸载 Fast 恢复切换前的配置，保留另装的 Docs。撤销升级恢复上一版，撤销安装恢复安装前状态。若原先双装且都启用，恢复后需重新选择。
- `applied` 只表示文件事务完成。重启后用 `agy plugin list` 和宿主面板核实状态，确认仅加载一套 Fast MCP 工具和一个 Fast SessionStart。若宿主另存状态，请在对应账户先禁用旧插件再启用新插件，回退后也需手动核对。

在 Node 24 下用 `npm run test:antigravity` 运行[迁移验收](integration/antigravity-migration/README.md)。它模拟宿主选择，在隔离目录运行真实的本地 MCP 和 SessionStart。

## 从根目录验证

使用 Node 20+、npm、Python 3.9+ 和 Git。以下命令面向完整 Git 检出。

```sh
npm ci --prefix packages/agent-fast
npm run typecheck
npm run build
npm test
npm run pack:check
```

- `build` 构建 Fast 并运行 Harness 自检。`test:fast` 和 `test:docs` 可分开运行。后者先执行 `npm run assets` 同等的严格版本和非空资产检查，再执行 Python 测试。
- 根验证固定使用 Fast 锁文件安装的 TypeScript，缺失时报错。独立 Harness 无需安装 Fast，可用 `DOCS_HARNESS_TS_MODULE_DIR` 指定可信 node_modules。缺少 Node 或 TypeScript 时 TS 函数检查告警，纯 JS 记录降级说明，相关测试可跳过。
- `pack:check` 在临时目录分包离线安装，验证两个 bin、MCP 和 Harness 项目初始化。独立交付时在各包内执行 `npm pack`。Harness 精简包只含分发清单中的资料，用 self-test 验包，完整档案的严格治理在源码树运行。
- 各包也可单独复制源码，进入对应目录按包内 README 操作。Fast 先运行 `npm ci`。只有根级工作流在合仓生效。

## 兼容入口

```sh
python3 scripts/harness.py release sync --strict
python3 scripts/harness.py assets-check --target . --strict
python3 scripts/harness.py project check --target ../my-project
```

根转发器保持调用者工作目录。目标解析为合仓根时（含根下省略目标）指向 Docs Harness 源包，其他目标按当前目录解析。包内 CLI 保留原行为。源包版本同步只针对该包，勿对合仓根直接运行包内 release 命令。

可直接运行 `sh scripts/githooks/pre-commit` 做快速检查。包内 setup.sh 安装的转发钩子通过 Git 公共目录跨工作树共享，需单独决定是否启用，构建和测试不会安装它。根转发钩子只检查 Docs Harness。

## 跨包契约

提交和发布前从合仓根运行 `python3 -IB contracts/check.py`（Node 24、Python 3.9+、Git 2.31+）。[静态契约](contracts/README.md) 单独在 CI 运行，覆盖工具别名、规则字节预算、工作树和 Codex 钩子。无需安装依赖，契约不进入任一分发包。

## 本地项目迁移预演

在完整合仓中用 Python 3.9+ 和 /usr/bin/git 运行[隔离预演](integration/downstream/README.md)。只传入已授权的本地仓库物理绝对路径及完整提交号。以下示例使用本仓历史快照，CI 只用临时合成样例。

```sh
python3 -IBS integration/downstream/rehearse.py "$(pwd -P)" c29cb7cc8d13a68b0dda506ef42402dd4bef079d
npm run test:downstream
```

预演只在副本应用并回退，固定 `--host skip`。JSON 报告包括执行权限变化、区外内容保留、资产前后对比和回退结果。`needs_delivery` 表示仍待提交，未验证远端。

## 双包离线回归

在 POSIX 环境用 Python 3.11+、Node 20+ 和 Git 运行 [双包测试](integration/README.md)。先用 Fast 锁文件预热当前平台的 npm 缓存，再执行独立的离线测试。已有完整缓存可直接执行最后一行。

```sh
export COEXIST_CACHE="$(npm config get cache)"
npm ci --prefix packages/agent-fast --ignore-scripts --replace-registry-host=always --cache "$COEXIST_CACHE"
npm run test:integration
```

测试从缓存复制锁文件指定的内容，分别构建、打包和安装两包，用临时 HOME 检查 Claude Code 与 Codex 的安装顺序、禁用项和损坏配置。CI 为它单设作业，常规 `npm test` 仍可使用 Python 3.9。完整 Python 测试需要 Pillow（3.9 使用 11.3.0，3.12 使用 13.0.0）及 PATH 上的 python3.9。
