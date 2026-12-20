# Agent Boost — `agent-fast`

**面向 Orca 等多 Agent 工作台的通用延迟、Token 与多 Worktree 加速底座** — 一套零运行期依赖引擎，按需分层适配 **Google Antigravity**、**Claude Code**、**OpenAI Codex**、**DeepSeek Harness** 与 **`pi` / `oh-my-pi`**。

[English](README.md) · [简体中文](README.zh-CN.md) · [Agent Boost 合仓](https://github.com/HackSing/agent-boost)

> 隶属 **[Agent Boost](https://github.com/HackSing/agent-boost)**（整合 `agent-fast` 多宿主加速/遥测与 `docs-harness` 系统化根因排查与工程治理）。为保持向后兼容，npm 包名、CLI 命令（`agent-fast`、`agent-fast-mcp`）、MCP 前缀及环境变量均保留原 `agent-fast` 命名。
>
> 核心底层工具引擎基于 [`agy-fast`](https://github.com/INK-Q/agy-fast)（MIT 协议，完整署名见 [`NOTICE`](NOTICE)）演化而来，并彻底解耦为「宿主无关引擎 + 统一 Hook 协议转译 + 分宿主按需下发 + 按工作树隔离快照缓存」。

## 为什么是「按宿主对症下药」，而不是全塞 MCP？

不同 Agent 的性能瓶颈完全不同：给追求极简的 `pi` 硬挂重型 MCP 反而增加每轮固定 Token 开销；给 Claude Code / Codex 强行替换原生单文件编辑也得不偿失。`agent-fast` 会自动按宿主瓶颈分层下发：

| Agent 宿主 | 核心瓶颈 | `agent-fast` 默认下发形态 |
| :--- | :--- | :--- |
| **Antigravity**（桌面端 / CLI / Orca ACP） | 工具串行云端审批 + 8.8 KB 易溢盘 | **完整原生插件**：全量 5 工具急加载 + 8.8 KB 护栏 + `SessionStart` 钩子 + 规则（支持 `--replace-agy-fast` 平滑停用旧版防冲突） |
| **Claude Code** | 探索轮次多 + 测试日志炸上下文 + 冷启动重复摸底 | **裁剪版 MCP**（`batch_search` / `quick_outline` / `read_slices` / `run_checks`）+ `SessionStart` 协议转译钩子 + 精简 `CLAUDE.md` 规则 |
| **Codex CLI** | 探索轮次多 + 测试日志炸上下文 + 冷启动重复摸底 | `config.toml` 裁剪版 MCP + `hooks.json` `SessionStart` 桥接（含持久化 `[hooks.state]` 信任） + 精简 `AGENTS.md` 规则 |
| **DeepSeek Harness（DSH）** | 重复检索与检查 | **原生 Cordis 插件**：4 个原生工具 + 会话开始自动注入工作区快照 + 保守只读 `pwsh` 快路径 + 精简规则，另含 `doctor --dsh-usage`（可用 `--dsh-transport mcp` 回退 MCP） |
| **`pi` / `oh-my-pi`** | 极致追求低系统提示词开销 | **零常驻 MCP**：CLI 命令垫片 + `<1 KB` 按需 `SKILL.md` + 可选轻量 TS `SessionStart` Extension |
| **Orca 工作台** | 多 Git Worktree 并行反复冷扫 | 按工作区、宿主、Orca 工作树 ID 和字节预算隔离快照缓存 + `agent-fast doctor --orca` 一键多端体检 |

Antigravity 规则只列出已配置工具。已知范围直接读，陌生文件超过 300 行先定位符号再分段读，为长行和其他上下文留出余量。

## 快速开始

```bash
# 先干跑预览本机检测到的所有 Agent 适配计划（不改任何配置）
npx agent-fast install --dry-run

# 自动识别并一键配置本机全部已装 Agent
npx agent-fast install

# 仅在明确选择停用旧 agy-fast 时使用
npx agent-fast install --targets antigravity --replace-agy-fast

# 一键检查 Orca 及旗下各 Agent 健康状态
npx agent-fast doctor --orca
```

引擎偏好和溢出文件默认保存在 `~/.cache/agent-fast`。可用 `AGENT_FAST_CACHE_DIR` 指定缓存位置，用 `AGENT_FAST_SPILL=off` 关闭溢出写盘。引擎仍兼容显式设置的 `AGY_FAST_CACHE_DIR` 和 `AGY_FAST_SPILL`，新变量优先。每个引擎实例最多保留 20 个文件，轮转时也会清理超过 24 小时的 Agent Fast 溢出文件。

### 从旧源码检出升级

更新前暂停宿主，备份旧检出（含 `dist/`）、链接、宿主配置和插件。在新合仓根执行 `npm ci --prefix packages/agent-fast && npm run build`，成功后 `cd packages/agent-fast`。根构建保留原根 `dist/`，根 `npm link` 成功也可能继续运行旧版。

原链接用户在这里构建后执行 `npm link`。在 Bash 中用 `type -a agent-fast agent-fast-mcp` 检查路径，对照 `agent-fast --version` 和 `node dist/agent-fast.mjs --version`。原单包用户用 `node dist/agent-fast.mjs install --targets codex --dry-run` 预览，换成原宿主和选项，确认后去掉 `--dry-run` 重装。核对 MCP 和 Hook 绝对路径，重启并验证。根统一安装器不会自动接管。回退时暂停宿主，在原路径恢复旧检出，原链接用户在旧根重新执行 `npm link`，恢复配置与插件后重启。

## DeepSeek Harness（DSH）

从源码安装时，在 Fast 包目录先运行 `npm ci` 和 `npm run build`。

```bash
node dist/agent-fast.mjs install --targets dsh --dry-run
node dist/agent-fast.mjs install --targets dsh
node dist/agent-fast.mjs doctor
node dist/agent-fast.mjs doctor --dsh-usage --sessions 5
```

适配器安装的是原生 DSH Cordis 插件：把构建产物 `dist/dsh-plugin.mjs` 复制到 `$DSH_HOME/agent-fast/dsh-plugin.mjs`（默认 `~/.dsh/agent-fast/dsh-plugin.mjs`），在 `$DSH_HOME/cordis.patch.yml` 中 upsert 插件行 `agent-fast-dsh`（按 patch 文件锚定的相对路径 `./agent-fast/dsh-plugin.mjs`），并移除/迁移旧的 `agent-fast-mcp` 行。无关的 YAML 条目、注释和 `!!js` 表达式都会原样保留。插件在 DSH 宿主进程内直接注册 `batch_search`、`quick_outline`、`read_slices` 和 `run_checks`（不再走 MCP 子进程），并通过 `agent/pre-step` waterfall 在每个会话首次注入 `[agent-fast startup snapshot]` 用户消息（基于会话事件持久去重，resume 不重复）；跳过 home/根目录/空目录，异常时 fail-open。

默认提供 `batch_search`、`quick_outline`、`read_slices` 和 `run_checks`。工具 `cwd` 默认取当前 DSH 会话工作区，显式传入的 `cwd` 参数优先。安装时加 `--profile readonly` 可排除命令执行，`minimal` 只保留搜索和大纲，`full` 则额外启用 `apply_edits`。如需沿用旧的 MCP 客户端，加 `--dsh-transport mcp`。安装时还会在 `$DSH_HOME/AGENTS.md` 中写入带标记的规则段：原生形态使用原生工具名，MCP 回退形态使用 `mcp__agent-fast__*` 名称；规则只列出当前工具集启用的工具。已有 MCP 配置的用户重新运行安装命令即可迁移，切换工具集后也请在 Orca 中新开 DSH 会话。运行 `node dist/agent-fast.mjs brief --host dsh` 可预览默认规则。

原生插件还注册了保守的 `pwsh` `tools/execute` 快路径（通过插件行配置 `interceptPwsh: true` 默认启用；`--dsh-intercept-pwsh false` 可关闭）：仅拦截输出可与真实 PowerShell 逐字节一致的命令——`git status`/`log`/`grep`/`diff` 简单形式（以 argv 数组直接 spawn git、无 shell，原样返回真实 stdout/stderr/exit code）、单文件 `Get-Content`/`cat`/`type`（支持 `-TotalCount`/`-First`/`-Head` 或 `-Tail`/`-Last`；直接读取文件并按 PowerShell 兼容的 BOM/UTF-8 解码、行切分与平台行尾输出，非 UTF-8 或超大文件回退），以及仅带 `-Name` 的 `Get-ChildItem`/`ls`/`dir`（仅名称、目录不带尾斜杠、按提供程序顺序目录在前，匹配 Windows Hidden 属性与 dotfile 行为；表格输出形态及 `-File`/`-Directory`/`-Force`/`-Recurse` 一律回退）。`Select-String`/`rg` 不拦截，因为无法保证输出逐字节等价。快路径返回符合 `pwsh` 前台输出 schema 的规范结果，由 DSH 正常渲染，不带任何 agent-fast 头；任何管道、重定向、赋值、多语句、副作用、未知参数、工作区外路径、参数异常、取消、超时、spawn 失败或无法保证忠实的场景都调用 `next()` 回退真实 `pwsh`；命中/回退仅在内存计数（不新增会话事件类型）。

CLI 支持 Node 20。DSH 日志分析需要内置 zstd 支持（Node 22.15+ LTS 或 24+），缺少时会明确提示并跳过分析。

`doctor --dsh-usage [--sessions N] [--json]`（默认 N=10）会解压多帧 `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` 日志、跳过损坏帧，并按会话报告：快照注入次数、模型/工具目录、按工具名的调用计数、`pwsh` 命令分类（`asar`、`node-script`、`readonly-explore`、`other`）及每条命令是否命中快路径分类器，以及事件中存在时的耗时、job 耗时、工具错误与 token 用量汇总。

ACP profile 只在启动时应用 patch：安装或重装后需要重启 DSH 或新开 DSH 会话。`doctor` 会检查已安装插件文件与 `dist` 是否一致、插件行是否存在且唯一（含 profile、`interceptPwsh`）、是否有遗留 MCP 行、规则是否匹配，并提示重启要求。运行 `node dist/agent-fast.mjs uninstall --targets dsh` 只移除适配器管理的插件行、插件文件和规则段，不触碰用户其它配置；遇到冲突的注册会拒绝覆盖并报告。

`batch_search`、`quick_outline`、`read_slices` 还支持通过虚拟路径原地读取 Electron `.asar` 归档——不落盘解包、不产生临时文件。整包作用域传归档路径（`.../resources/app.asar`），条目/目录作用域传虚拟路径（`.../resources/app.asar/out/shared/foo.js`），可用于 `path` / `paths` / `lineRanges` / `symbols`；`batch_search` 在归档内支持 text、regex、symbol、glob、fuzzy 查询，并用虚拟路径标注结果，后续可直接交给 `read_slices` / `quick_outline`。`unpacked` 条目从同目录兄弟 `<archive>.asar.unpacked/` 读取；归档头只解析一次并按解析路径 + mtime + size 缓存，packed 条目用定位读取原地读取。任何 `..` 越出归档根的路径都会被拒绝；规模守卫包括 header 64 MB、条目数 200k、单条目 2 MB（内容搜索跳过）/ 10 MB（读取上限）、候选 50k、累计扫描 256 MB 以及原有调用时间预算；内容搜索会跳过二进制、lockfile、`*.min.*`、`*.map` 与超大条目。缺失/非法归档、缺失条目、把目录条目传给 outline/slice、以及归档内不支持的 `git`/`related` 查询都会返回明确错误。

已知限制：`pwsh` 快路径保持保守，只加速上述路径位于会话工作区内的逐字节忠实子集；其余命令（管道、`Select-Object`、脚本、`Select-String`/`rg`、表格形态列表、`-Name` 之外的参数、工作区外路径，以及非 UTF-8/超大文件读取等）仍会回退启动真实 `pwsh` 进程。`.asar` 虚拟路径仅支持 Electron ASAR 归档（只读、单归档；不支持 symlink 条目、嵌套归档以及归档内 `git`/`related` 查询；触发扫描预算时会截断并给出提示）。模型仍会自行选择工具；自动快照、原生工具描述与进程内快路径共同构成当前提速层。

## Codex Hook 信任

Codex 只会执行在 `~/.codex/config.toml` 中持久化了信任状态的 hook（`[hooks.state.'<hooks.json>:session_start:<groupIdx>:0']`，含 `enabled = true` 与 `trusted_hash = "sha256:<currentHash>"`）。`install --targets codex` 会把 agent-fast 的 `SessionStart` 组追加到 `~/.codex/hooks.json` 已有组之后（key 索引随 Orca/用户已有组变化），并在 `config.toml` 标记块内写入对应 `[hooks.state]` 条目；Windows 下同时写原生反斜杠与正斜杠源路径两种 key，保留无关配置、注释及外来 hook/信任条目；`uninstall --targets codex` 会移除受管 hook、MCP 块、规则块和受管信任条目；重复安装幂等并会刷新过期的索引/哈希。

为避免硬编码未公开的哈希算法，适配器会调用真实 Codex：把 `config.toml` 与 `hooks.json` 复制到临时 `CODEX_HOME`（不改动真实 `~/.codex`），通过 `codex app-server` 的 `hooks/list` 获取该 hook 在当前 key 索引下的 `currentHash`，再写回本地。Codex 可执行文件依次从 `AGENT_FAST_CODEX_BIN`、`PATH`、Orca 的 `codex-hook-trust.json`、`config.toml` 的 `CODEX_CLI_PATH`、常见安装位置以及可列举时的 `%ProgramFiles%\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe` 查找。若找不到二进制或 `hooks/list` 失败/超时，安装会 fail-open：不写猜测的哈希、仍然成功安装并给出警告；`doctor` 会报告 hook 未受信任（不健康）并提示在 Codex Hooks UI 中批准、使用 `--dangerously-bypass-hook-trust` 运行 Codex，或在 Codex 可用后重新安装。`doctor` 会将受管 `hooks.state` 与 `hooks/list` 的 `currentHash` 对比并报告 `trusted` / `modified` / `disabled` / `untrusted` / `unverified`。更多探测记录与回退说明见 [`docs/codex-hook-trust.md`](docs/codex-hook-trust.md)。

## 开源协议与署名

本项目采用 [MIT License](LICENSE) 开源。`src/engine/` 下的核心检索、多语言大纲、切片、编辑与并发检查引擎模块衍生自 `agy-fast` v0.3.5（MIT 协议），完整版权声明见 [`NOTICE`](NOTICE)。
