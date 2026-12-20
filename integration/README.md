# 双包离线回归

在含 `packages/agent-fast` 和 `packages/docs-harness` 的合仓根目录运行

```sh
python3.11 integration/coexist.py
```

需要 POSIX、Python 3.11+、Node 20+、npm 和 Git。默认从 `~/.npm` 只读复制 Agent Fast 锁文件对应的缓存内容，或用 `COEXIST_CACHE` 指定已预热的 npm 缓存根目录（包含 `_cacache`）。须备齐当前平台 esbuild 和 yaml 等锁定依赖，缺失时离线构建会失败。请用普通 Python 模式运行。

- 两个包分别复制、打包，删除源码副本后从本地 tgz 安装到不同目录。验证旧版 CLI 和 Python 控制器入口。Docs Harness 是私有包，通过安装包内的 `scripts/harness.py` 部署到临时 Git 项目。确认退出码 3 对应待提交，提交后重新克隆，运行下游检查与升级预览，再用来源包升级修复缺失模板。
- Codex、Claude Code 分别按两种顺序显式安装并重复写入。检查 Orca 与第三方钩子、MCP、规则、Codex 信任记录和禁用项。默认项目升级前后比较用户文件，卸载 Agent Fast 后直接读取产品输出。整份 JSON/TOML 按解析结果比较，仅移除 Fast 的 SessionStart、信任项与 MCP，保留 Docs Stop、第三方和禁用状态。规则及额外用户文件与初始内容逐字节比较，Stop 脚本同时比对卸载前内容与包内原件，检查文件增删。每个损坏配置写入方使用独立 HOME，要求拒绝且用户文件无变化。
- Git 限本地文件协议，屏蔽系统、全局配置和共享钩子。npm 离线，禁用更新检查。使用 Agent Fast 自带的 fake Codex 应答信任查询。跳过真实宿主、真实插件执行、旧插件下载、其他宿主和 Windows。本测试未验证权限、崩溃恢复或产品统一回滚。统一安装器的黑盒验收和可选真实 Codex 验证见[宿主生命周期说明](host-lifecycle/README.md)。

## 基线问题复现

在上述命令末尾追加单个测试名可单独复现。保留失败断言，修复后应全部通过。

- `Coexist.test_invalid_codex_toml` 将 config.toml 写为 `[broken`，运行 Agent Fast 的 `install --targets codex`，检查退出码与用户文件。
- `Coexist.test_invalid_claude_json` 将 settings.json 写为 `{broken`，运行 Docs Harness 的 `project upgrade --host claude-code --apply`，检查拒绝前是否已复制 Stop 脚本。
- `Coexist.test_disabled_codex_session_start` 安装 Agent Fast 后将其 SessionStart 信任项设为 `enabled = false`，显式安装 Docs Harness，再重复安装 Agent Fast，逐步检查禁用状态。
