# 本地提交迁移预演

从可信合仓检出运行，每次只传一个已授权仓库根目录的物理绝对路径和该仓可读的完整小写 SHA-1 提交号。用系统 Git（/usr/bin/git）、Python 3.9+ 和本地 /tmp，不安装任何包。直接执行脚本或用 python3 -IBS 启动。

```sh
# 当前合仓工作树内可复现的合仓前 agent-fast 历史提交
integration/downstream/rehearse.py "$(pwd -P)" c29cb7cc8d13a68b0dda506ef42402dd4bef079d
python3 -IBS integration/downstream/test_rehearse.py  # 或 npm run test:downstream
```

- 只读标准 Git 对象库，支持带绝对双向指针的普通 linked worktree。提交须已完整存在本地。拒绝 URL、分支、标签对象、缩写、符号链接路径、共享 alternates、快照中的链接和子模块。没有拉取、LFS 展开、依赖安装或远端核验。使用已授权的小型、静止、本地可信对象库，按提交导出所有 blob 到内存，磁盘需容纳临时 Git 仓和备份。工具不提供恶意 Git 数据、资源耗尽或并发替换的系统沙箱。
- 在空 Git 环境中读取原始 blob，忽略源配置、索引、hooks、过滤器、未提交文件和本地忽略文件。新建临时基线提交并逐条核对树清单。临时 HOME 和工具路径只提供 Git，禁用 hooks、Git 传输及自动取件。只运行本合仓 packages/docs-harness/scripts 控制器，使用隔离 Python，固定 project upgrade --host skip。每次预览直接调用未经修改的根入口，无论返回成功还是报错，均检查包括忽略文件、日志和 Git 元数据在内的内容、权限、修改及状态变更时间。仅应用和资产检查在进程内关闭本地用量记录，以便精确核对变更清单。资产检查使用完整 assets-check，隐藏 Node 以避免加载输入仓模块，TS/JS 函数检查可能降级，警告只计数。
- 对比资产检查前后结果。允许旧树缺少脚手架，要求升级后无失败。校验只读预览、应用计划、报告文件和实际内容及模式变化一致，再次预览必须为空。仅接受新增、受管更新、入口区块合并和索引追加。受管脚本、模板及 hooks 依赖控制器安装指纹检查，配置沿用控制器迁移规则，检查顶层键保留及使用日志偏好和安装时间。入口区块外按字节核对，追加时要求原文件完整保留，因而会拒绝部分换行或尾空白规范化。遇到私改冲突、未知动作、旧文件删除或人工迁移时停止，需另行审查。
- 进入预演后即使验证失败也用完整备份替换一次性副本，核对所有工作文件的内容、模式和 Git 状态，然后清理临时目录。回退仅验证一次性副本的快照恢复，不覆盖真实项目、未提交状态或远端回滚。

标准输出为单行 JSON。退出 0 且 ok 为真表示本次预演通过。commit 是提交短号，planned_files 和 matched_files 按文件去重。mode_changes 记录已有文件的 Git 可执行位变化（previous、current）和内容是否同时变化（content_changed），仅列明 scripts/harness.py，其余路径归为 other。新增文件不计为权限切换。before、after 和 asset_delta 为资产计数及变化，stable、outside_preserved、rollback 记录验证结果。退出 1 时查看 stage 和 error，未运行的检查省略。无原始路径、文件内容、控制器输出或错误堆栈。needs_delivery 和 pending_commit 表示临时副本仍待提交，in_head 也只针对临时基线。remote_verified 始终为假。
