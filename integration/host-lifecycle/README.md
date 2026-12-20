# 宿主管理入口黑盒验收

在合仓根目录使用 POSIX、Node 20+ 和已备齐两包运行产物的工作副本。测试自身只用 Node 内置模块和既有 fake Codex，无需联网。先按产品构建说明生成 Fast dist，保留 Docs Harness 的 scripts。测试不执行 npm 或构建。

```sh
node integration/host-lifecycle/run.mjs --self-test
node integration/host-lifecycle/run.mjs > /tmp/host-lifecycle-results-$$.jsonl
echo $?
```

退出 0 表示所选模式通过，1 表示存在失败，2 表示参数错误或缺少入口。JSONL 每次调用记录场景、预期、退出码与 HOME 快照是否一致，最后按场景输出 pass。首个断言失败后继续下一个场景。不会转储子进程原文、事务 ID 或用户文件。隐私断言在 stdout 和 stderr 查找配置中的明文哨兵，未检查编码变体。

## 范围与判据

- 默认模式从临时工作目录用当前 Node 的绝对路径启动仓库的 installer/cli.mjs，显式指定 --home 与 --json。每个场景新建有空格的临时 HOME，仅传入指定环境，屏蔽全局和系统 Git 配置、共享钩子及 npm 更新。PATH 前置假宿主，Codex 使用旧测试的信任查询应答器，其余返回 97。未验证真实宿主加载、真实信任、网络下载或 Windows。
- Codex 读取 contracts/shared.json 的路径和归属，结合 integration/coexist.py 的固有夹具检查两个事件、信任项、MCP、规则和第三方内容。Claude 同样跑两种安装顺序，并分别先卸掉最早安装的模块。重复安装预期零变更，doctor 预期只读。Codex 单测预置禁用 Stop 和手改禁用 SessionStart。TOML 与 YAML 使用固定夹具的文本断言，未覆盖任意语法。
- DSH 检查原生插件文件、Cordis 行和第三方注释。Antigravity 检查插件清单、禁用的旧插件及独立 Stop。Pi 仅 Fast，Qoder 和 ZCode 仅 Docs。缺依赖用例复制 installer、packages 和根 package.json 到临时目录，跳过链接，要求副本先能预览，再删去副本的 Stop 脚本，要求 both 原子拒写。
- 无 --apply 的预览、重复、拒绝和 doctor 比较整个目标树的路径、类型、权限、链接目标和文件 SHA-256，包含目录，不含时间戳。检查坏配置、父目录或文件软链接、越界事务 ID、用户手改后的回滚和卸载。拒绝须非零并返回约定 JSON。只能检测最终可见变化，无法发现写后立即撤销。
- 回滚用例取本次 both 安装返回的 id，先预览再实际执行 rollback --id … --apply。在清理前比较 Codex 或 Claude 宿主目录、.claude.json 和 .docs-harness/hooks 文件内容与权限，允许空目录和宿主目录外的私有账本保留。finally 仅删除一次性目录，不复制原件恢复，也不作为产品回滚成功的证据。

## 保护边界

安装后用户手改 SessionStart 禁用项会令事务前像失配。此时继续安装 Docs 必须失败，并保持整个目标树不变。另一用例在撤销原事务后以预置禁用配置安装 Docs，检查禁用项仍然保留。自检用临时探针注入越界写、预览写入、泄露及非法 JSON。运行 `npm run test:host-lifecycle` 依次执行自检和产品验收。

跨宿主用例通过真实命令回滚 DSH 安装、卸载与恢复 Claude Docs，检查共享脚本权限和内容。旧脚本、手写规则块与指向旧运行目录的处理器由单独用例覆盖。

## 可选的真实 Codex 离线核验

统一安装器离线生成信任值，默认黑盒测试中的替身无法证明 Codex 接受该值。在 macOS 上使用 Python 3.11+ 普通模式、已构建的 Fast 和可信的原生 Codex 可执行文件。下例为 Apple Silicon 上的一种 npm 安装布局，按本机实际路径调整。不要传入 npm 的 JS 启动脚本。

~~~sh
python3.12 integration/host-lifecycle/real-codex.py --binary \
  /opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex
~~~

脚本在 /private/tmp 下新建 HOME、CODEX_HOME、XDG 目录及工作目录，白名单传递环境。通过 macOS sandbox-exec 禁止 Codex 网络访问、读取 /Users 及查询 securityd，二进制须放在 /Users 外。沙箱不可用时测试失败。安装器使用本地回环锁。Codex 仅运行版本查询和 stdio app-server 初始化、hooks/list，不启动模型会话，不执行钩子。允许 Codex 在临时目录生成运行文件，核对查询前后 hooks.json 与 config.toml 字节不变。

- 在空配置和混合组两种场景分别安装 both、重复安装并单独卸载 Fast 或 Docs。按来源路径、事件、组和处理器索引定位命令，逐条比较 currentHash 与 TOML trusted_hash，要求启用且 trustStatus 为 trusted。
- 混合组先取统一安装器生成的命令，卸载后将命令作为用户已有项放在禁用的第三方处理器之后。选择性卸载后，原有命令应恢复到安装前的 untrusted 状态，新增命令则应消失。两种情况下都要撤销对应授权，保留另一模块的信任。
- 输出首行为版本，随后为每个受管事件的 JSON，退出码 0 表示全部通过。macOS arm64 上 codex-cli 0.179.0 实测四个场景共 20 条受管记录均匹配，包括无 matcher 的 SessionStart 和空字符串 matcher 的 Stop。未覆盖其他版本、平台或实际会话触发。
