# DSH 适配层 v2：让 DSH 真正吃到 agent-fast 提速

> 状态：Phase 0–4 完成并在真实 `~/.dsh` + 真实 Orca DSH 会话中验证。Phase 1：原生 4 工具 + 首步快照注入 + 适配器迁移/doctor/规则；Phase 2：`pwsh` 只读快路径（输出保真，真实验证命中）+ `doctor --dsh-usage`；Phase 3：`.asar` 虚拟路径（真实 archive + 真实 Orca DSH 会话重放验证）；Phase 4：收尾、清理与验证记录（见 §12）。可选 persistent-pwsh 实验未启用（不在本轮范围）。
> 关联看板条目：`DSH 适配层 v2：让 DSH 真正吃到 agent-fast 提速`（Orca item #1）。

## 1. 背景：为什么现在的 DSH 适配层吃不到提速

当前 DSH 适配器（`src/adapters/dsh.ts`）只交付两样东西：

1. 在 `~/.dsh/cordis.patch.yml` 注册 `@deepseek-ai/dsh-mcp-client`，暴露 4 个 MCP 工具
   （`batch_search` / `quick_outline` / `read_slices` / `run_checks`）；
2. 在 `~/.dsh/AGENTS.md` 末尾追加 6 行工具选择规则。

2026-12-17 16:39 的 Orca DSH 会话（session id `00000000-0000-0000-0000-000000000001`，cwd `C:\workspace\agent-fast`）日志给出了直接证据：

| 检查项 | 结果 |
| --- | --- |
| 模型 | `deepseek-v4-flash` |
| 模型可见工具 | 31 个，其中 4 个 `mcp__agent-fast__*` 描述完整 |
| 规则注入 | 初始 user message 第 20934 字符处有 agent-fast 规则块 |
| 整场工具调用（58 步到 16:47） | 72 次：`pwsh` 71 次、`glob` 1 次、agent-fast 0 次、`read`/`grep` 0 次 |
| 模型推理提及 agent-fast/MCP | 0 次（5 次字符串匹配全是仓库路径） |
| 任务类型 | “为啥 orca 的标签页关了就自动消”，约 50 次调用在解析 Orca 打包后的 Electron `app.asar` |

结论：不是注册/注入失败，而是三层叠加：

1. **交付形态只有被动规则**：没有 SessionStart hook / 快照注入（对比 Claude/Codex/Antigravity 走 `hook-bridge.ts`）；
   规则压在 21.6 KB `~/.dsh/AGENTS.md` 末尾，且系统提示里还有更硬的原生工具指令。
2. **模型选择**：`deepseek-v4-flash` 整场把 `pwsh` 当万能锤，纯提示词改不动。
3. **任务覆盖**：大量操作为 `.asar` 二进制归档，现有 4 个工具只处理磁盘普通文本文件，读不了归档内部。

## 2. 目标与验收标准

### 2.1 目标

- 新 DSH 会话自动注入工作区快照（等价于 Claude/Codex 的 SessionStart hook），不再靠手动 `snapshot`。
- agent-fast 的 4 个工具以**原生工具**注册进 DSH，不再走 MCP 子进程往返；模型真的会选。
- 即使模型仍想用 pwsh，只读探索命令也能在工具层被引擎快路径接住，减少进程启动。
- 能直接搜索/读取 `.asar` 归档内部文件（Electron 应用）。
- `agent-fast doctor --dsh-usage` 直接读 `~/.dsh/sessions` 出报表，可量化验收。

### 2.2 验收基线

以 16:39 会话为 baseline：`71 pwsh + 1 glob，0 agent-fast`。

- 探索型任务新会话 100% 注入快照（一次且仅一次，resume 不重复）。
- 原生 agent-fast 工具被实际调用。
- 只读探索型 pwsh 调用减少 ≥50%（拦截或改选）。
- `.asar` 任务中可直接搜索/读取归档内文件，无需临时解包脚本。
- 任务成功率不降，每步 token 不显著增加。
- `install` / `uninstall` / `doctor` 通过单测，并在一次真实 Orca DSH 会话中验证。

## 3. 总体架构

1. 新增构建入口 `src/dsh-plugin/index.ts` → `dist/dsh-plugin.mjs`（esbuild 打包，把现有 agent-fast 引擎打进去，
   零外部依赖；`scripts/build.mjs` 增加第 4 个 entry）。
2. `dsh` 适配器把 `dist/dsh-plugin.mjs` 复制到 `~/.dsh/agent-fast/dsh-plugin.mjs`，并在
   `~/.dsh/cordis.patch.yml` 插入插件行 `agent-fast-dsh`（相对路径按 patch 文件锚定；沿用现在 MCP 行同一挂载层，
   已验证该层对 Orca 的 DSH 会话生效）。
3. 插件运行在 DSH 宿主进程内，只做四件事：
   - `ctx.tools.register()` 原生注册 `batch_search` / `quick_outline` / `read_slices` / `run_checks`；
   - `agent/pre-step` 首步注入工作区快照（user message，`source.kind = agent-fast-snapshot`）；
   - 工具层路由：工具描述内置“用我替代 pwsh 的 X”指引；`tools/execute` 包裹只读探索型 pwsh 做进程内快路径；
     可选 `tools/post-execute` 提示；
   - 不新增 session event 类型，指标全部从现有会话日志推导。
4. MCP 行与 `AGENTS.md` 规则块迁移到原生形态；保留 `--dsh-transport mcp` 作为回退。

### 已确认的技术依据（来自本机 DSH 0.3.0-rc.3 安装包文档与源码）

- 插件形态：普通 `.mjs`，`export const name` + 可选 `inject` + `export function apply(ctx, config)`；
  配置中的相对路径插件按 patch 文件位置锚定（`references/composition-reference.md`）。
- 工具注册：`ctx.tools.register({ name, description, parameters, output: { schema, render }, execute })`，
  可用纯 JSON Schema，无需 import `@deepseek-ai/dsh-tools`（参照本机 `.agent-presets/preset/custom-bash.mjs`）。
- 事件/扩展点（`references/practices.md`）：`agent/pre-step`（waterfall，返回 `{...decision, messages}`）、
  `tools/pre-execute`、`tools/execute`（包裹归一化派发）、`tools/post-execute`（可替换结果、附加 context）、
  `tools/result`、`ctx.systemPrompt.section()`、`agent.inject()`、`ctx.tools.restrict()`。
- 会话日志：`~/.dsh/sessions/<cwd 编码>/<session-id>/session.v4.jsonl.zstd`，多帧 zstd；
  记录含 `request/header`（工具目录）、`tool/call`、`tool/result`、`assistant/message`（含 `usage`）等。
- Orca 里的 DSH 会话走的是宿主级工具组合（`dsh-base` + 应用层，非 web preset），宿主级插件行可覆盖；
  ACP profile 使用启动时 patch，安装后需要新开 DSH 会话/重启 DSH 进程。
- DSH 自带 `@deepseek-ai/dsh-tool-pwsh-persistent`（持久 pwsh，Windows 可用），可作 Phase 3 实验项。

## 4. 子系统设计

### 4.1 引擎：`.asar` 虚拟路径（独立于插件，可并行）

- 状态：**已实现**，详见 §11（实现细节、限制、测试与真实 archive 验证）。
- 新增 `src/engine/utils/asar.ts`：
  - 只读解析 asar header（pickle 头 + JSON 头），不落盘解包；
  - 把 `<x>.asar/<内部路径>` 解析成条目并读字节；`unpacked` 条目走 `.asar.unpacked` 磁盘文件；
  - 条目枚举、glob 匹配；header 按 mtime/size 缓存。
- `fs-utils` / `batch-search` / `read-slices` / `quick-outline` 接入 `.asar/` 路径：
  - 文本与正则搜索、glob、outline/skeleton、按行 slice；
  - 沿用现有 budget 与结果上限；跳过大条目/二进制；错误信息明确。
- 只读；普通磁盘文件现有行为零改动。

### 4.2 DSH 原生插件（`src/dsh-plugin/index.ts` → `dist/dsh-plugin.mjs`）

- **工具注册**
  - 复用现有工具实现与 schema，输出走 `output.render`；
  - `cwd` 默认取 `exec.agent?.session?.header?.cwd`，显式传入时优先；
  - 工具描述里直接写清替代关系（`Get-ChildItem`/`Select-String` → `batch_search`，
    `Get-Content` → `read_slices`，多命令 → `run_checks`）；`.asar/` 虚拟路径说明等 Phase 3
    引擎落地后再加入，避免描述未实现能力；
  - 工具集受 `--profile` 控制，复用 `resolveToolsForHost('dsh', profile)`。
- **快照注入**
  - `agent/pre-step` waterfall，首步调用
    `generateWorkspaceSnapshot({ workspaceDir, host: 'dsh', useCache: true })`；
  - 结果作为 user message 加进 `decision.messages`（spread decision，保留其它字段）；
  - 按 session 持久去重（扫描 session events 确认未注入过，resume 安全）；
  - 跳过 home/根目录/空目录；任何异常 fail-open（不注入）。
- **路由与 pwsh 快路径（Phase 2）**
  - `ctx.on('tools/execute', ...)` 包裹 `pwsh`：保守 allowlist 识别只读探索命令
    （`Get-ChildItem`/`ls`、`Get-Content`/`cat`/`type`、`Select-String`、`rg`、`git grep/status/log` 等简单形式），
    进程内走 agent-fast 引擎直接返回，不 spawn pwsh；
  - 任何管道、赋值、写操作、复杂参数或解析不确定 → `next()` 走真实 pwsh；
  - 路径以 session cwd 解析；命中/回退都计数；可用 config 关闭；
  - 可选 `tools/post-execute` 对未命中的探索型 pwsh 结果附一次性提示（限频、可关）；
  - 具体 `exec` / 返回结构在 Phase 0 用 PoC 确认。
- **持久 shell 实验（Phase 3，可选）**
  - 用 patch 把 `tool-pwsh` 换成 `@deepseek-ai/dsh-tool-pwsh-persistent` 并挂所需 terminal 行；
  - 作为独立开关，先 benchmark 有明确收益再考虑默认。
- 生命周期：所有监听/注册用 `ctx.effect` / `ctx.on` 返回值管理；插件卸载自动撤销。
- 兼容与健壮性：内部异常只 warn，不让请求/工具失败。

### 4.3 适配器（`src/adapters/dsh.ts`）

- **install**
  1. 校验构建产物；
  2. 复制插件到 `~/.dsh/agent-fast/dsh-plugin.mjs`（原子写）；
  3. upsert `cordis.patch.yml` 插件行 `agent-fast-dsh`（config 带 `profile`、`snapshot`、`interceptPwsh` 等）；
  4. 迁移：移除旧 `agent-fast-mcp` 行；
  5. 更新 `~/.dsh/AGENTS.md` 规则为原生工具名（或删掉以省 token）；
  6. 提示需要新开 DSH 会话/重启 DSH（ACP profile 启动时 patch）。
- **uninstall**：只删除自己管理的行/文件/规则段，保留用户其它 YAML 与 `!!js` 表达式。
- **detect / doctor**
  - 插件文件存在且与当前 dist 一致（过期提示重装）、行已挂载无重复、MCP 遗留、规则匹配、构建产物；
  - 新增 `doctor --dsh-usage [--sessions N]`：解析多帧 zstd 的 `session.v4.jsonl.zstd`，
    输出快照注入、工具调用分布、pwsh 命令分类（asar/node/只读探索/其它）、耗时与 `usage`。
- **传输选择**：`--dsh-transport native|mcp`，默认 native；MCP 仅作回退。

### 4.4 规则与文档

- `buildRoutingRulesMarkdown('dsh')` 改用原生工具名并压缩；
- `README.md` / `README.zh-CN.md` 更新 DSH 章节（安装形态、迁移、`doctor --dsh-usage`、已知限制）。

## 5. 分阶段落地与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **Phase 0** | 小 PoC：验证相对路径插件在 DSH 加载、原生工具进目录、`agent/pre-step` 注入进日志、`tools/execute` 返回结构 | 新会话日志能看到原生工具与注入消息 |
| **Phase 1** | 插件原生 4 工具 + 首步快照注入 + 适配器 install/doctor/uninstall/迁移 + 规则更新 + 单测 | 真实 Orca DSH 会话自动带快照，模型实际调用原生工具，无报错 |
| **Phase 2** | pwsh 只读快路径 + 工具描述/提示 + `doctor --dsh-usage`（已实现，待真实 DSH 重装后复测） | 复测同类探索任务对比 16:39：探索型 pwsh 次数降 ≥50%，拦截结果与真实 pwsh 等价（参数组合测试），未命中全部回退 |
| **Phase 3** | `.asar` 虚拟路径接入 + 重放 16:39 任务；可选 persistent pwsh benchmark | `.asar` 虚拟路径已实现并通过单测与本机 Orca/DSH 真实 archive 只读验证（能直接搜/读 `app.asar` 内 JS，无需临时解包脚本）；16:39 同类任务在真实 Orca DSH 会话中的重放待 coordinator 复测；可选 persistent-pwsh 实验未启用（不在本轮范围） |
| **Phase 4** | 文档、默认值、旧 MCP 路径收口 | `npm test` + typecheck + doctor 全绿 |

## 6. 测试与验证

- 单元（`test/agent-fast.test.mjs`）：
  - asar reader：测试内构造小归档，验证虚拟路径读取、glob、搜索、unpacked；
  - 适配器 install/uninstall：patch 往返保留无关 YAML/`!!js`，插件文件复制，MCP-only 旧配置迁移；
  - 插件纯逻辑：pwsh 命令分类器（allowlist）、快照注入去重判定、工具 schema 映射；
  - 会话日志分析器：zstd 多帧 fixture → 计数。
- 集成/实测（Orca + DSH）：
  - 安装到本机 DSH，重开 DSH 会话；
  - 跑普通探索任务 + 16:39 同类 asar 任务；
  - 用 `doctor --dsh-usage` 检查新会话：快照消息出现一次、原生工具调用、pwsh 占比、错误；
  - 对比 baseline 的调用数、耗时、token。

## 7. 风险与对策

| 风险 | 对策 |
| --- | --- |
| DSH 升级改插件 API | 插件全 fail-open；doctor 报版本/能力探测；加载失败提示切回 `--dsh-transport mcp` |
| 相对路径插件解析失败 | Phase 0 先验证；回退绝对路径行或按官方 bundle 方式安装 |
| 模型还是不选原生工具 | 不靠堆提示词，靠工具描述 + `tools/execute` 拦截兜底 |
| 拦截 pwsh 误伤 | 只读 allowlist；不确定一律 `next()`；错误不伪造输出；可一键关闭 |
| asar 大文件/异常 | 只读头解析 + 条目大小上限 + 透明报错；unpacked 走磁盘 |
| ACP 启动时 patch 导致不生效 | 安装后提示新开会话/重启 DSH；doctor 检测提示 |

## 8. 决策记录

- 默认用原生插件替换 MCP 行，保留 `--dsh-transport mcp` 回退。
- 允许 `tools/execute` 拦截只读 pwsh 探索命令（可关闭，不确定就回退）；Phase 2 先测量再定是否默认开。
- Phase 2 决定：保守只读 `pwsh` 快路径**默认开启**（适配器写入 `interceptPwsh: true`，插件配置缺省也为 `true`；`--dsh-intercept-pwsh false` 可关闭），因为单元测试覆盖了分类器正反例、快路径返回 shape 与回退/取消路径；真实 `~/.dsh` 重装后的实测数据仍待 coordinator 复测。
- `.asar` 覆盖先只做 ASAR，zip/jar 以后再说。

## 9. Phase 0 验证记录（DSH 0.3.0-rc.3）

工作区沙箱拒绝写入真实 `~/.dsh`（备份 `~/.dsh/cordis.patch.yml` 即被拒绝），因此 PoC 与插件实测均在
工作区内隔离的 `DSH_HOME`（复制 shipped profile 文件，走同一条 `$DSH_HOME/cordis.patch.yml` 用户层）完成；
真实 `~/.dsh` 未被修改。网络模型调用在隔离 home 中因无凭据返回 `MISSING_CREDENTIAL`，但 turn 的
`agent/pre-step`、`request/header` 与 session log 均已落盘，足以验证插件加载、工具目录与快照注入。

> 收尾说明：验证期间临时目录 `.dsh-poc/`（隔离 DSH_HOME、PoC 与 `inspect-session.mjs`）和 `.orca-inspect/`
> 已清理，不随仓库提交；下文出现的路径仅为当时的证据记录。

### 9.1 相对路径插件行

- 在 `DSH_HOME=C:\workspace\agent-fast\.dsh-poc\home` 的 `$DSH_HOME/cordis.patch.yml` 写入：
  `- insert: - id: agent-fast-poc, name: ./poc-plugin.mjs`，插件文件放在 patch 同目录。
- 以 `cwd=C:\workspace\agent-fast` 启动 `dsh --profile headless --json "hello from poc"`，插件 `apply()` 被调用；
  `./poc-plugin.mjs` 按 patch 文件位置解析成功（进程 cwd 下并无该文件）。
- 证据：`.dsh-poc/poc-log.txt`、`.dsh-poc/home/sessions/--D-Project-agent-fast--/session-ea58f80b-2aa6-4050-99fa-da95c1bb17fc/session.v4.jsonl.zstd`。

### 9.2 纯 JSON Schema 原生工具与 `agent/pre-step` 注入

- PoC 插件用 `ctx.tools.register({ name: 'poc_probe', parameters: {type:'object', ...}, output: { schema, render }, execute })`
  注册，未 import 任何 DSH 包；新会话日志 `request/header` 的 `tools`（24 个）包含 `poc_probe`。
- `ctx.on('agent/pre-step', async (payload, next) => { const decision = await next(); return { ...decision, messages: [...decision.messages, msg] }; })`
  注入的 `user/message`（`source.kind = "agent-fast-snapshot"`）落在 session log，且位于首条 `request/header` 之前。
- Session 事件校验对 `user/message.source.kind` 只要求非空字符串（`dsh-session/src/validation.ts`），自定义
  `agent-fast-snapshot` 合法并随日志持久化。
- resume 验证：`dsh --profile headless --json --session-id session-ea58f80b-... "second turn"` 的 `agent/pre-step`
  读到 `events=23 already=true`，日志中 `agent-fast-snapshot` 仍只有 1 条。去重通过 `await agent.session.readEvents()`
  扫描 `user/message` 事件完成。
- 真实插件（`DSH_HOME=.dsh-poc/live-home`，由 `agent-fast install --targets dsh` 安装）同样实测：日志
  `.dsh-poc/live-home/sessions/--D-Project-agent-fast--/session-ba492a9e-4919-4195-91e3-1dad54053f30/session.v4.jsonl.zstd`
  的 `request/header` 含 `batch_search` / `quick_outline` / `read_slices` / `run_checks`（27 个工具，不含
  `mcp__agent-fast__*`），首条 `user/message` 含 `source.kind=agent-fast-snapshot` 与
  `[agent-fast startup snapshot] Workspace: C:\workspace\agent-fast`；resume 后快照事件数仍为 1。
- 未验证项：真实 `~/.dsh` 安装、真实 Orca ACP 会话、带凭据时模型实际调用原生工具（隔离 home 无凭据，模型请求
  以 `MISSING_CREDENTIAL` 结束）。

### 9.3 `tools/execute` 包装的精确形状（Phase 2 依据）

来源：`@deepseek-ai/dsh-tools/src/contracts.ts`、`src/events.ts`、`src/pipeline.ts`、
`@deepseek-ai/dsh-tool-pwsh/src/index.ts`。

- 监听签名：`ctx.on('tools/execute', async (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> => ...)`
  （waterfall；agent-scoped 监听只收到该 agent 的调用）。
- `exec`（`ToolDispatchExecution`，即去掉 `signal` readonly 的 `ToolExecution`）：
  `{ callId, rootCallId, name, arguments, agent?, toolStep?, parent?, definition?, host?, token, signal }`。
  `arguments` 是已解析、深冻结的模型参数对象（`pwsh` 为 `{ description, command, timeoutMs?, workdir?, run_in_background?, sandbox_permissions?, justification? }`）；
  `exec.agent?.session?.header?.cwd` 是会话工作区；`exec.definition` 是解析后的工具定义；
  `exec.signal` 可临时替换但必须恢复（pipeline 会把调用方 signal 重新 fuse）。
- `next()` 返回规范化后的 `Promise<ToolExecutionResult>`：
  - 成功：`{ isError: false, value: JsonValue, content: ContentBlock[], meta?, additionalContexts?, concludesTurn? }`；
  - 失败：`{ isError: true, error: { message: string, info?: { name, code, reason? } }, content: ContentBlock[], ... }`。
- 关键约束：`tools/execute` 返回的成功结果不是原样透传——pipeline 的 `normalizeDispatchResult` 会重新走
  `createSuccessResult(exec, definition, result.value)`：`value` 必须通过该工具 `output.schema` 校验，随后由
  该工具的 `output.render(exec.arguments, value)` 生成模型可见 `content`（`content` 字段被忽略）。
  因此 Phase 2 若要短路 `pwsh`，需返回符合 `pwsh` `oneOf` 输出 schema 的 `value`（foreground 形状：
  `{ kind:'foreground', cwd, exitCode, signal, timedOut, aborted, timeoutMs, stdout:{text,truncated}, stderr:{text,truncated} }`，
  可选 `sandbox` 段），或者成功时走 `next()`；失败可直接返回
  `{ isError:true, error:{ message, info? }, content:[{ type:'text', text:'Error: ...' }] }`（错误结果不重渲染）。
- 其他可用点：`tools/pre-execute` 可返回 `{kind:'allow'|'deny'|'cancel'|'ask'}`；`tools/post-execute` 可返回
  `{kind:'accept', content?, value?, additionalContexts?}` 或 `{kind:'block', feedback, info?}`。

## 10. Phase 2 实现与限制（已修复 live 验证发现的输出忠实性问题，待真实 DSH 复测）

### 10.1 精确 `pwsh` 输出 schema（来自本机 DSH 0.3.0-rc.3 安装包）

从 `resources/app.asar` 的 `@deepseek-ai/dsh-tool-pwsh/src/index.ts` 与 `src/render.ts` 确认，`pwsh` 的
`output.schema` 是 `oneOf`（background / promoted / foreground）；快路径返回 foreground 规范值：

- `{ kind: 'foreground', cwd: string, exitCode: number|null, signal: string|null, timedOut: boolean,
  aborted: boolean, timeoutMs: number, stdout: { text, truncated, spillPath? },
  stderr: { text, truncated, spillPath? } }`，可选 `stopped`、`sandbox`；`additionalProperties: false`。
- pipeline 的 `normalizeDispatchResult` 会用 `output.schema` 校验 `value`，再用 `pwsh` 的
  `output.render`（`renderPwshResult`）生成模型可见文本；因此快路径只返回符合该 schema 的 `value`，
  `content` 仅作占位。快路径失败/不确定一律 `next()`，不自行构造 `isError`。
- 实现返回的值：`kind:'foreground'`、`cwd`=有效工作目录、`exitCode`=真实退出码（`Get-Content`/`Get-ChildItem`
  成功时为 0；git 为真实退出码，如无匹配 `git grep` 返回 1）、`signal`=真实关闭信号或 `null`、`timedOut:false`、
  `aborted:false`、`timeoutMs`=调用方 `timeoutMs`（缺省 120000，仅作元数据）、`stdout:{text,truncated:false}`、
  `stderr:{text,truncated:false}`（git 的真实 stderr），不伪造错误或 sandbox 段。

### 10.2 分类器与快路径映射（`src/dsh-plugin/pwsh-classifier.ts` / `pwsh-fastpath.ts`）

- 纯函数 `classifyPwshCommand(command)` → `{kind:'fastpath', plan}` 或 `{kind:'passthrough', reason}`。
- 只接受单条、无管道/重定向/赋值/多语句/脚本块的命令；未加引号的 `| & ; < > ( ) { } $ @ #` 以及反引号、
  `! % , =` 一律 passthrough；双引号内 `$`/反引号、未闭合或混合引号、超长命令同样 passthrough。
- 允许的只读命令：
  - `Get-ChildItem`/`gci`/`ls`/`dir`：**仅接受 `-Name`**（加可选 `-Path` 或单个位置路径）。直接 `fs.readdir` 保留
    提供程序枚举顺序，目录优先分组，输出纯名称 + 平台行尾（无尾斜杠、无路径前缀、无表格）；Windows 下通过
    `attrib <dir>\* /d` 读取 Hidden 属性过滤隐藏项（dotfile 在 Windows 默认可见），Unix 下隐藏 dotfile；任何
    symlink/特殊项、attrib 失败或无法映射的项都回退 `next()`。不带 `-Name`（PowerShell 表格）、`-File`/`-Directory`/
    `-Force`/`-Recurse`/`-Filter`/`-Include`/`-ErrorAction` 等一律 passthrough。
  - `Get-Content`/`gc`/`cat`/`type`：单文件 + `-Path`，可选 `-TotalCount`/`-First`/`-Head` 或 `-Tail`/`-Last`。
    直接读取文件：识别 UTF-8/UTF-16LE/UTF-16BE BOM，无 BOM 时严格 UTF-8 解码；按 PowerShell 行切分语义（`\r\n`/
    `\n`/`\r`）去除行尾并按平台行尾（Windows `\r\n`）逐行输出，空文件输出空串；文件 >1MB、非 UTF-8、二进制或
    读取失败回退 `next()`。
  - `git`：仅 `status`/`log`/`grep`/`diff`，token 仅允许安全字符并复用 `validateReadonlyGitArgs` 只读校验；以
    `spawn('git', argv, { cwd, env: NO_COLOR/PAGER/GIT_PAGER, stdio: pipe })` 直接执行（不经 shell/pwsh），
    原样返回真实 stdout/stderr/exit code（含非零退出与 stderr 警告）；spawn 失败、超时、取消或输出超过 4MB 回退 `next()`。
  - `Select-String`/`sls`/`rg`：**不拦截**（输出无法保证与真实 PowerShell/rg 逐字节一致，全部 `next()` 回退）。
- 路径通配符、`~` 家目录展开、未知参数、`Invoke-*`/`Remove-*`/`Set-*`/`New-*`/`Out-File`/`Start-Process`/
  `node`/`npm` 等一律 passthrough。
- 运行时额外限制：`run_in_background:true`、`sandbox_permissions`/`justification`、非法参数、缺 session cwd、
  home/根目录工作区、`workdir` 越界、所有目标路径（realpath）越出会话工作区、信号已取消、git/attrib spawn
  失败、超时或输出超限 → 全部 `next()` 回退真实 `pwsh`。`exec.signal` 在开始前、执行中（Promise.race 并向
  子进程传播 abort）和
  返回前均检查，取消时不返回成功结果。
- 命中/回退仅在内存 `PwshFastPathStats` 计数（`pwshCalls`/`hits`/`fallbacks`/按 plan/按 reason），不写新 session event。
- 适配器 native 行写入 `interceptPwsh`（默认 `true`），`install --dsh-intercept-pwsh false` 可关闭；doctor 显示
  `pwsh read-only fast path: enabled|disabled`。`tools/execute` 监听通过 `ctx.effect`/`ctx.on` 注册，插件卸载可撤销。

### 10.3 `doctor --dsh-usage`（`src/core/dsh-usage.ts`）

- 解析 `$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）下最近的
  `session.v4.jsonl.zstd`，手写 zstd 帧边界解析（Node `zstdDecompressSync` 只解首帧），逐帧解压；
  损坏/截断帧跳过并计数后向后续有效帧重同步；文件缺失/不可读、目录不存在均优雅报告并退出 0。
- 每会话输出：快照注入（`source.kind=agent-fast-snapshot` 计数）、模型与工具目录大小/原生工具、
  按名称工具调用数与分组（agent-fast native / MCP / pwsh / other）、`pwsh` 命令分类
  （`asar`/`node-script`/`readonly-explore`/`other`）、每条 pwsh 命令是否命中分类器（plan/reason）、
  工具错误数、`elapsedMs`、`jobElapsedMs` 与 `usage` token 合计（事件存在时）。
- 支持 `--sessions N`（1–100，默认 10）和 `--json`；文本报表列出每条 pwsh 命令的分类与命中/回退原因。

### 10.4 已做验证与剩余事项

- 已完成：`npm run build`、`npm run typecheck`、`npm test` 全绿（15 项测试，新增分类器正反例、mock
  `ctx`/`next` 的 `tools/execute` 忠实输出/回退/取消/配置关闭/计数测试（含 `Get-ChildItem -Name` 顺序与
  Hidden 过滤、`Get-Content` BOM/空行/无尾换行/编码回退、`git log/status/grep` 与真实 git 输出一致）、合成多帧
  zstd + 损坏帧 + 缺失目录的 doctor 测试、适配器开关测试）。
- 字节忠实性实测：本机无 `pwsh`（DSH `resolvePwshPath` 回退 `powershell.exe` 5.1），用
  `powershell.exe -NoLogo -NoProfile -NonInteractive -Command "<ENCODING_PREAMBLE><command>"` 与快路径
  逐项对比 stdout/stderr/exitCode；33 个 fastpath 用例零差异：`Get-ChildItem src/adapters -Name`、
  `Get-ChildItem dir -Name`/`.`（含目录优先顺序、dotfile 可见、`attrib +H` 隐藏项剔除）、
  `Get-Content package.json`（全量/`-TotalCount 5`/`-First 5`/`-Head 5`/`-Tail 3`/`-Last 3`）、`lf/crlf/noeol/
  empty/trailingblank/blankonly/one`、UTF-8 BOM、UTF-16LE、无 BOM 中文、`-TotalCount/-First/-Head/-Tail/-Last`，
  `git log --oneline -3`、`git status --short`、`git grep ... src`、`git diff --stat`（含 stderr 警告）、
  无匹配 `git grep`（exit 1）；另外确认 `Get-ChildItem`（无 `-Name` 表格）、`Select-String`、`rg` 走 passthrough。
  修复前 live 观察到的 `## Query 1 [git] ...` 头已不再出现。
- 已用真实 `~/.dsh/sessions`（只读）跑过 `doctor --dsh-usage`：baseline `69ff6c35` 解析出 71 次 pwsh /
  1 glob、`asar=50, node-script=9, readonly-explore=6, other=6`、快路径命中 0（全部因多语句/管道/脚本/工作区外
  路径 passthrough），符合保守策略；当前 worker 会话与 Phase 1 live 会话均可正常统计。
- 剩余（coordinator）：重装到真实 `~/.dsh` 并新开 DSH 会话后，确认 native 行 `interceptPwsh: true`；
  用 `Get-ChildItem src/adapters -Name`、`Get-Content ...`、`git log --oneline -3` 等做 live 复测（确认输出与真实
  pwsh 一致，无 agent-fast 头）；复测 16:39 同类任务与 16:39 baseline 对比。注意：本 worker 沙箱下 Node 子进程
  spawn 受命名管道限制可能 EPERM；真实 DSH 宿主进程可正常 spawn git/attrib（已由 Phase 2 live 拦截验证日志
  证明宿主可运行快路径），若宿主 spawn 失败则快路径会 fail-open 回退 `next()`。`Get-ChildItem -Name` 在
  Windows 依赖 `attrib` 读取 Hidden 属性；attrib 失败时回退真实 pwsh。

## 11. Phase 3 实现与限制（`.asar` 虚拟路径）

### 11.1 引擎模块（`src/engine/utils/asar.ts`）

- 只读解析 Electron ASAR：前 8 字节 size pickle（`4` + header pickle 字节长度），随后 header pickle（payload size + string 长度 + JSON header）；条目数据起点为 `8 + headerSize`；条目 `offset` 同时兼容数字与历史字符串写法（Orca 的 `app.asar` 使用字符串 offset）。
- 不落盘解包、无临时文件：packed 条目用 `FileHandle.read` 按位置读取；`unpacked` 条目读同目录兄弟目录 `<archive>.asar.unpacked/<inner path>`。本机 Orca `app.asar` 的 7596 个文件中 7502 个是 `unpacked`（`out/**` 等），该路径是真实的读取路径；DSH `app.asar` 有 1754 个 `unpacked` 条目。
- header 以模块内 `Map` 缓存（最多 32 个 archive），键为 resolve 后路径（Windows 小写），每次使用前校验 `mtimeMs + size`，变化则重读。
- 虚拟路径语法 `<archive>.asar/<inner posix path>`：Windows 同时接受 `/` 与 `\`（`.asar` 段匹配大小写不敏感），POSIX 只接受 `/`；解析时拒绝 NUL 与任何 `..` 段（工具在 `path.resolve` 之前先对原始输入做语法校验，避免 `..` 被折叠后逃逸）；仅 `<archive>.asar` 表示 archive root，可用于整包搜索/glob。
- 安全与规模守卫：header 上限 64 MB、目录嵌套上限 64 层、条目/目录总节点上限 200,000（超出置 `truncated` 并截断枚举）；packed 的 `offset + size` 必须落在 archive 数据区；条目默认读取上限 10 MB；header 中 `link`（symlink）条目可识别但不支持读取，返回明确错误；缺失/非法 archive、缺失条目、目录条目均返回明确错误。
- 未支持：zip/jar 等其它归档、嵌套 asar（内层 `.asar` 仅按普通条目路径处理）、symlink 条目跟随、写入/解包。

### 11.2 工具接入

- `read_slices` / `quick_outline`：`outlines`、`slices`、`lineRanges`、`symbols` 中的 `.asar/` 虚拟路径经 `readAsarVirtualTextFile` 读取（BOM/UTF-16/GB18030 解码沿用 `decodeTextBuffer`），行号、符号体、outline/skeleton 逻辑完全复用现有实现；对 archive root 或目录条目返回 `ERROR: asar path is a directory, not a file...` / `... archive root, not a file entry...`；缺失 archive/entry 同样在对应 section 中输出明确 `ERROR:`。
- `batch_search`：当 `path` 指向 `.asar` archive 或内部条目/目录时走 asar 分支：
  - `text` / `regex` / `symbol`：遍历作用域内条目（整包 / 目录前缀 / 单条目），沿用 Node fallback 的匹配、`contextLines`、`outputMode=content|files_with_matches|count`、`maxResults` 与 `maxChars`/8.8KB 预算逻辑；结果标签为相对 `cwd` 的虚拟路径（跨盘时为绝对正斜杠路径），可直接作为后续 `read_slices` / `quick_outline` 参数；`enclosing=true` 通过 `buildEnclosingSection` 新增的 `readTextFile` hook 读取 asar 条目（支持 `symbol` + enclosing）。
  - `glob`：枚举作用域内条目，按 glob / `fileType` 匹配并输出虚拟路径；保留 `buildGlobFallbackPlan`（`|` 与裸关键字）兜底提示和 `maxResults` 截断后缀。
  - `fuzzy`：对匹配条目路径执行 `rankFuzzyPaths`。
  - `git` / `related`：在 asar 内明确报错不支持，避免静默给出错误结果。
- 内容搜索守卫：单条目 >2 MB 跳过；`isLikelyBinary` 二进制跳过；保留 lockfile / `*.min.*` / `*.map` 噪声排除（显式 glob/fileType 可命中）；**不应用**工作区 `DEFAULT_IGNORE_DIRS`（`node_modules`/`out`/`dist` 是 archive 内真实内容，例如 DSH 源码位于 `dsh/node_modules/@deepseek-ai/...`，必须可搜）；候选上限 50,000、累计扫描上限 256 MB、每次调用 60s deadline，触发任一上限即截断并提示 `scan budget reached`。`read_slices` 单条目读取上限 10 MB。
- 普通磁盘路径行为不变：`parseAsarVirtualPath` 仅在路径含 `.asar` 段时生效；`batch_search` 对真实名为 `*.asar` 的目录回退普通文件系统流程。
- 工具描述与 DSH 规则块加入了 `.asar/` 虚拟路径说明（`src/dsh-plugin/index.ts`、MCP 回退描述 `src/engine/mcp-server-core.ts`、`buildRoutingRulesMarkdown('dsh')`）；未新增 DSH session event 类型，未改其它 host adapter，未 commit/push。

### 11.3 测试、构建与类型检查

- `test/agent-fast.test.mjs` 新增测试内 ASAR fixture 构造（按 pickle 格式写 header + packed data，混合字符串/数字 offset，并写入 `.asar.unpacked`）和 1 个综合用例，覆盖：整包/子目录 glob；整包 text 搜索并用返回标签做后续 `read_slices` 行范围读取；单条目 regex 搜索；symbol 搜索与符号体切片；`quick_outline` outline + skeleton；unpacked 条目搜索与阅读；二进制与 >2 MB 大条目跳过；缺失 archive、非法 archive、缺失条目、目录条目错误；search 与 slice 的 `..` 遍历拒绝且不泄露兄弟文件。
- 结果：`npm test` 16/16 通过（`node --test` 约 10.7s，含全部既有用例）；`npm run typecheck` 通过；`npm run build` 通过（4 个 dist entry 全部产出）。
- 说明：本 worker 的 `pwsh` 沙箱下直接运行 `npm run build`/`npm test` 时 esbuild/测试 runner 需要管道 stdio，触发 `spawn EPERM`；按工具说明以 escalated permission 原样重跑同一命令后完成上述验证。该限制不影响真实 DSH 宿主进程内插件。

### 11.4 真实 archive 验证（本机，只读，未解包整包）

在 `C:\workspace\agent-fast` 下用构建产物 `dist/agent-fast.mjs` 直接执行；以下均为实际命令与观测输出节选：

1. Orca `app.asar` 整包 glob：

   ```powershell
   node dist/agent-fast.mjs search --glob "out/**/*.js" --path "C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar" --max-results 8
   ```

   输出节选：

   ```text
   ## Query 1 [glob] out/**/*.js (in C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar)
   C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account-list-format.js
   C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account-selection.js
   ...
   ... [truncated at 8 of 6921 files]
   ```

2. Orca `app.asar` 整包文本搜索（同时命中 packed 与 unpacked 条目）：

   ```powershell
   node dist/agent-fast.mjs search --text "orca-compiled-output" --path "C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar" --max-results 5
   ```

   输出节选（约 2.0s 完成整包扫描，无 budget 截断）：

   ```text
   ## Query 1 [text] orca-compiled-output (in C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar)
   C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/main/chunks/packed-backend-startup-HTAtzg1t.js
     661: ...orca-compiled-output...
   C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/package.json
     2:   "name": "orca-compiled-output",
   ```

3. Orca `app.asar` 内 JS 条目 outline：

   ```powershell
   node dist/agent-fast.mjs outline "C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account.js" --cwd C:/workspace/agent-fast
   ```

   输出节选：

   ```text
   ## Outline: C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account.js (189 lines)
   L26-L40 [function] addAgentNodePaths
   L42-L75 [function] runAgentLoginInTerminal
   ...
   ```

4. Orca `app.asar` 内 JS 条目行范围切片：

   ```powershell
   node dist/agent-fast.mjs slice "C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account.js:26-34" --cwd C:/workspace/agent-fast
   ```

   输出节选：

   ```text
   ## Slice: C:/Users/alice/AppData/Local/Programs/orca/resources/app.asar/out/cli/accounts/account.js (189 lines)
   --- L26-L34 (of 189) ---
   26: function addAgentNodePaths(env) {
   ...
   34:     if (missing.length > 0) {
   ```

5. DSH `app.asar` 内源码目录按已知字符串搜索：

   ```powershell
   node dist/agent-fast.mjs search --text "renderPwshResult" --path "C:/Users/alice/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-pwsh/src" --max-results 5
   ```

   输出节选：

   ```text
   ## Query 1 [text] renderPwshResult (in C:/Users/alice/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-pwsh/src)
   .../src/index.ts
     42: import { renderPwshJobRead, renderPwshPromoted, renderPwshResult } from './render.ts'
     542:               : renderPwshResult(value as RenderablePwshResult, escalationModes),
   .../src/render.ts
     48: export function renderPwshResult(
   ```

6. DSH `app.asar` 内 TS 条目 skeleton 与符号体：

   ```powershell
   node dist/agent-fast.mjs outline "C:/Users/alice/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-pwsh/src/index.ts" --skeleton --cwd C:/workspace/agent-fast
   node dist/agent-fast.mjs slice "C:/Users/alice/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-pwsh/src/render.ts::renderPwshResult" --cwd C:/workspace/agent-fast
   ```

   输出节选：`## Skeleton: ... (661 lines)`（含 `export const name = 'tool-pwsh'`、`export interface Config`、`export function apply` 等）；`## Symbols: .../src/render.ts (140 lines)` / `--- [function] renderPwshResult L48-L86 (of 140) ---` 及完整函数体。

### 11.5 已知限制与待 coordinator 验证

- 限制：只读；仅 ASAR；不支持 symlink 条目、嵌套 archive、asar 内 `git`/`related` 查询；`batch_search` 的 archive 内容搜索受 50k 候选 / 256 MB 累计扫描 / 60s 调用预算限制（超限会截断并提示窄化 `path`/`glob`），所以超大 archive（如 DSH 约 515 MB packed+unpacked）整包稀有字符串搜索可能截断，按子目录/条目搜索不受影响；Orca `app.asar`（约 177 MB 条目总量，其中约 150 MB 为 unpacked）整包搜索可完整扫描。
- 可选 persistent-pwsh 实验（§4.2 Phase 3 可选）**未启用、未实现**，保持不在本轮范围。
- 待 coordinator live 验证：重装 `~/.dsh` 插件并新开 Orca DSH 会话，按 16:39 同类任务重放（检查 Orca `app.asar`），确认模型实际调用原生 `batch_search`/`read_slices`/`quick_outline` 的 `.asar/` 虚拟路径且无需临时解包脚本，并用 `doctor --dsh-usage` 对比 16:39 baseline（71 pwsh + 1 glob）。

## 12. Phase 4 收尾：真实环境验证结果（2026-12-17）

### 12.1 真实 `~/.dsh` 安装状态

- 备份：`~/.dsh/cordis.patch.yml.bak-agent-fast-v2`、`~/.dsh/AGENTS.md.bak-agent-fast-v2`（安装前原始内容）。
- 最终插件行：`{"id":"agent-fast-dsh","name":"./agent-fast/dsh-plugin.mjs","config":{"profile":"default","snapshot":true,"interceptPwsh":true}}`。
- 插件文件：`~/.dsh/agent-fast/dsh-plugin.mjs`（与 `dist/dsh-plugin.mjs` 一致）；`doctor` 对 DSH 报
  `[OK] Agent-fast DSH plugin and tool routing configured`。
- 验证时临时目录 `.dsh-poc/`、`.orca-inspect/` 已从仓库工作区清理。

### 12.2 真实 Orca DSH 会话验证（逐阶段）

| 验证 | 会话 / 方式 | 结果 |
| --- | --- | --- |
| Phase 1 工具目录 + 快照 + 模型调用 | 真实 Orca DSH 只读 worker，session `a83d5720-478e-4acb-a019-c525c145a5c2` | `request/header` 28 个工具含原生 `batch_search`/`quick_outline`/`read_slices`/`run_checks`（无 `mcp__` 前缀）；快照消息 `source.kind=agent-fast-snapshot` 首请求前注入 1 次；模型推理主动识别 quick_outline 为 agent-fast 原生工具并实际调用 1 次（glob/read/grep 各 1，pwsh 2 次仅用于 worker 报告） |
| Phase 2 快路径命中 + 输出保真 | 真实 worker，session `6815453f-3457-4925-be1b-463703dbb24a`（修复后） | `Get-ChildItem src/adapters -Name` 与 `git log --oneline -3` 均无 `job/registered` 事件（进程内快路径命中）；输出分别为 8 个文件名与 `08cc3f8 feat: initial agent-fast v0.1.0 multi-agent accelerator`（无任何 agent-fast 头）；后续 `orca orchestration send` 两次调用有 job 事件（passthrough）。修复前 session `1361bedc` 暴露的 `## Query 1 [git] ...` 头已消失 |
| Phase 3 asar 重放 | 真实 Orca DSH 只读 worker，session `ef6dbfe6-fc66-4b9c-869e-dfd94e67f28d` | 67 次调用：`batch_search` 15、`read_slices` 8、`quick_outline` 2（原生 25 次，其中 16 次直接对 `app.asar` 虚拟路径）；`pwsh` 25（asar 19、readonly-explore 5、other 1）、`grep` 16、`glob` 1；快照 1 次；无文件改动 |

对比 16:39 baseline（session `00000000-0000-0000-0000-000000000001`）：72 次调用 = `pwsh` 71 + `glob` 1，
agent-fast 0 次，其中 `pwsh` 里 asar 相关 50 次、node-script 9 次。重放会话中 asar 调查已由原生工具承担
（16 次直接操作 `.asar/`），`pwsh`/`grep` 的其余调用主要是：

1. 模型遇到 Orca 打包缺口后做二次核对：`app.asar` 头部把
   `/out/shared/workspace-layout/client-views/session-tab-close.js` 与
   `/out/shared/workspace-session/workspace-session-close-intent-schema.js` 标为 `unpacked`，
   但 `app.asar.unpacked/` 中实际不存在这两个文件（已对照 header 与磁盘确认是 Orca 打包缺失，不是解析 bug）；
   工具按设计返回明确错误，模型随后写了内联 node 脚本复核 header；
2. 读取本仓库实现/文档做交叉确认，以及发送 worker 报告。

### 12.3 构建与测试

- `npm run build` 通过（4 个 dist 产物，含 `dist/dsh-plugin.mjs`）；`npm run typecheck` 通过；
  `npm test` **16/16 通过**（含 Phase 1/2/3 新增测试）。
- 未执行 git commit/push；改动保留在工作区（基于此前未提交的 DSH 适配器工作继续）。

### 12.4 剩余限制

- `.asar` 仅支持只读、单归档 ASAR；不支持 symlink 条目、嵌套归档、zip/jar，以及归档内 `git`/`related` 查询；
  超大归档（如 DSH ~515 MB）整包稀有字符串搜索可能触发 256 MB 扫描预算而截断，按子目录/条目搜索不受影响。
- 头部标为 `unpacked` 但 `app.asar.unpacked/` 实际缺失的条目无法读取（返回明确错误，属打包内容缺失）。
- `pwsh` 快路径保持保守，仅覆盖逐字节可复现的只读子集；`Select-String`/`rg`、表格列表、管道/脚本等仍 passthrough。
- 可选 persistent-pwsh 实验未启用；模型仍会自行选择工具，加速层为自动快照 + 原生工具描述 + 进程内快路径 + `.asar` 覆盖。
