# 合仓静态契约

在含两个完整源码目录的合仓根运行以下命令。建议 CI 使用 Linux、Python 3.11、Node 24 LTS 和 Git 2.31+。本地验证使用 macOS、Python 3.9.6 和 Node 24.18.1。Node 需要支持 registerHooks 与原生 TypeScript 类型剥离。无需安装包、联网、构建或启动宿主。

```sh
python3 -IB contracts/check.py
```

在 agent-fast 0.1.1 和 docs-harness 2.46.5 上的输出为

```text
PASS disabled drafts: 5 valid, 8 rejected
PASS 33 tool cases in Python + Node, rule bytes, worktrees, Codex hooks
```

在 PR 和发布前的独立 CI 作业执行，任一包或 contracts 变化都要运行，非零退出阻止集成。检查创建临时 HOME 和 Git 仓库，清空继承环境，禁用全局和系统 Git 配置及 hooks。仅测试进程加载兄弟目录源码。两个包继续独立构建、测试和发布，无需修改包内入口或复制契约。变更约定时在同一 PR 更新 shared.json、各自实现和样例。

## 当前检查范围

- shared.json 以工具规范名为键。每个前缀直接拼接规范名，原生为空。前缀是转录别名，多个宿主可共用。工具值仅表示给定 probeArgs 的预期分类，例如 run_checks 样例含 plan create 命令，检查只解析事件。Python 对照完整 FAST_ALIASES 并调用 _record_tool_call，Node 回放 extractDshTurnPayload。Fast 侧检查 ALL_TOOLS 和 DSH 两种路由输出。Antigravity 的前缀来自私有 pluginDocuments 中的插件名和服务器键，源码结构变化时需同步 probe.mjs 的两处匹配。
- AGENTS.md 按文件原始字节计，超过 24,000 才超限。用多字节内容覆盖上下边界，比较 Fast 的 Antigravity 超限扫描和 Harness 的预算状态。两包的预警和展示策略各自维护。
- 当前工作树的 gitDir 存放私有状态，Harness 的运行目录在其 docs-harness 子目录。主树和关联树共享 gitCommonDir，默认 hooks 也共享。用两个包实际解析的路径互校。测试不安装 Git 钩子。
- Codex 用户目录下的 hooks.json 按处理器归属。Harness 在临时主目录写 Stop，Fast 在同一文档内存副本添加和移除自己的 SessionStart，必须保留 Stop。未覆盖实际宿主信任、全部安装顺序或其他宿主。
- 漂移复现仅在临时副本进行。把 packages/agent-fast/src/engine/utils/snapshot.ts 的 ANTIGRAVITY_RULE_FILE_MAX_BYTES 改为 24_001，重跑得到 `24001 !== 24000`。单独改错 packages/docs-harness/scripts/dsh_root_cause_plugin.mjs 的双下划线 agent-fast 前缀，重跑得到 `AssertionError [ERR_ASSERTION]: mcp__agent-fast__batch_search`。

## 未启用的 v1 草案

draft.schema.json 每次描述一个对象。draft.cases.json 的反例用 base 指向从零计数的正例，再用 patch 浅覆盖。draft.mjs 仅检查这些样例涉及的关键字，未提供通用校验服务。

- codex-hook.v1 每条记录一个用户级命令处理器。group 和 handler 为零基下标，backupId 指向写入前的私有备份，afterSha256 为写后处理器的 SHA-256（RFC 8785 规范化 JSON 的 UTF-8 字节）。只允许在所有者、位置和摘要仍匹配且备份可用时恢复该条，遇到用户修改应停止。此草案不涵盖 TOML 信任记录。
- outline.v1 只允许 quick_outline 读取当前工作树根下单个普通文件。调用方固定工作区，接收方须拒绝链接和越界路径。每次请求对应一个 outline-result.v1，text 至多 4096 个 Unicode 码点。缺少 Fast、超时或结果无效均按 unavailable 处理，调用方继续独立工作。尚未实现调用、写入账本或回滚。
