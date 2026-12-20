# 统一诊断黑盒验收

从合仓根目录运行，使用 POSIX、Node 24、Git 和 Python 3。可用
`DIAGNOSTICS_PYTHON=/absolute/path/to/python3.12` 选择独立分包夹具的可信解释器。统一入口使用系统 /usr/bin/python3。
测试不安装依赖，不联网，不需要用户配置或真实 Codex。

```sh
node integration/diagnostics/run.mjs --self-test
node integration/diagnostics/run.mjs
```

第一条只验夹具。用 Docs Harness 的公开 `project init --apply` 建立临时 Git 项目，
在 PATH 只有 Git 和 Python、控制器副本只有 Python 分包时直接运行
`scripts/harness.py knowledge query` 并核对命中内容。还会运行 `assets-check --fast`，
验证文件树变化、执行标记和错误响应能被断言捕获。Node 仅负责驱动这一独立 Python
子进程测试。自检通过不能代替统一 CLI 验收。

第二条要求已集成 `diagnostics/cli.mjs` 且已构建 `packages/agent-fast/dist`。
缺入口或构建直接失败。测试只从进程外调用以下公开命令，检查 v1 组件状态、
退出码、截断、警告、数据和查询证据。沿用 contracts/shared.json 的 Codex 路径。
contracts 中的 outline.v1 草案只适用于 quick_outline，未启用或扩展该协议。

```sh
node diagnostics/cli.mjs --target ABS [--host codex --home ABS] [--query opalneedle] --json
```

- 分别打开和关闭项目 usage_log.enabled，覆盖默认快照、显式宿主和显式查询。
  每次调用前后递归比较项目（含 .git）、调用者 HOME、独立宿主 HOME 和边界外夹具的
  路径、类型、权限、inode、修改及状态变化时间、内容摘要和链接文本。忽略访问时间。
- 用分包副本 `packages/docs-harness` 的绝对路径查询 `plan`，另测 9 个匿名根条目、7 条命中、普通和敏感文件名，核对省略数和文本提示。查询前后也比对分包文件树。
- 用分包测试辅助函数生成双视口 PNG 和完整视觉审查记录，提交到临时 Git 仓库。分别删除审查字段、改错视口尺寸和重复截图，要求返回运行态资产失败。另在临时控制器注入子进程尝试，核对审计拒绝和执行标记。
- 普通 Git 项目不能被误报为已通过 Harness 检查。缺目标、相对路径、宿主参数不成对、
  缺查询值和未知参数须非零退出并给出提示。
- 通过收窄 PATH 隐藏 Python，通过移走临时副本 dist 隐藏 Fast，检查另一侧仍可用。
  仅替换临时副本中的 Python 控制器，分别输出私有 stderr 并退出 47、输出超过
  65536 字节的 JSON，检查失败、原退出码、截断和泄漏。正常项目先独立跑完再注入故障。
- 最后布置目标脚本、本地依赖、虚拟环境、Git 外部命令、宿主钩子和启动文件。
  这些夹具仅在被执行时写临时标记。越界知识链接与假凭据含专用哨兵，检查两个输出流。
  文件树和标记检查无法证明没有发生过任何瞬时访问，也不覆盖所有解释器与钩子。
  缺运行时用 PATH 隔离模拟，未卸载系统程序。未覆盖真实宿主。
- 文本输出核对四项范围，JSON 核对来源、预算和匿名采样降级。用精确文件与行号验证知识命中，禁止回传事实原文和忽略文件中的凭据。另测移除控制器、非法 JSON 及睡眠超时。

所有产品调用均在临时控制器副本、独立工作目录、白名单环境中以 shell=false 启动。
单次外层进程限时 50 秒，输出缓冲上限 1 MiB，结束时清理本次临时目录。
