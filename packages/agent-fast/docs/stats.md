# Fast v1 本机统计

执行 `agent-fast stats doctor` 检查现有策略和加载文件。用 `today` 或 `weekly` 读取本机 Orca Chat 当前可见投影与独立 Fast 记录。例如：

```sh
agent-fast stats today --features
agent-fast stats --days 7 --host codex --project my-app
agent-fast stats weekly --json
(umask 077; agent-fast stats weekly --html > "$HOME/fast-week.html")
```

仅支持本机 macOS 和当前 Orca 表结构。输出 HTML 仅用本地样式，无脚本或网络请求。查询不启用采集。显式选择单个宿主和已登记主项目，包含当前策略允许的 Orca 关联树。以下为操作示例：

```sh
agent-fast stats enable --host pi --project my-app
agent-fast stats pause --host pi --project my-app
agent-fast stats clear --host pi --project my-app
agent-fast stats revoke --host pi --project my-app
```

enable 建立私有授权和空文件或恢复暂停。pause 保留既有数据。clear 暂停并清空。revoke 清空并移除该授权。增强和记录互相独立。首次安装换入口后需新开会话。数据在 ~/.local/share/agent-fast/stats-v1，目录按宿主和策略槽位隔离，绑定主根和 Git 设备/inode。只追加固定字段，8 MiB 达限停写，可能有并发尾差。无自动轮转，按需清理。不要带着授权重新排列或替换策略根。原始帧、回取凭证和命令不会写入计数文件。回取记录只引用同一授权代次内随机生成的原检查事件 ID，与回取凭证独立。

## 如何读数

- Chat 用 session、epoch、item 主键的当前 revision，限定本机活动 epoch 和可见行，按 observedAt 半开区间。工具从 turn_item_id 关联到同域可见轮次。重查不能相加。项目过滤仅为验证过的当前根所对应的路径候选，历史身份不确定。checks 含旧别名，page_args 只表示回取参数可见。窗口 report 与 estimate 分开。
- Fast 仅是授权后可返回的本地尝试，时间精度为分钟。context 为到达共享判断的尝试，generated 为引擎产出。不是全部消息，也不等于用户看到。cacheLookup 是快照可查询条件，cacheHit 不指模型缓存。planned 是工具参数子项计数，executed 是检查进程拿到 pid，检查非零退出与工具异常分开。
- rawBytes 为进入折叠判定的可计原流。text_delta_bytes 为同次初始默认渲染减折叠正文和成功回取正文。rpc_delta_bytes 采用 JSON 字符串转义后的响应差，扣除回取请求和响应的规范化 JSON，不含帧头、额外模型轮次、外层包装和默认溢出提示。只统计同槽、同一观察窗口内，按随机事件 ID 逐组匹配且返回页序连续、唯一封装字节齐全的样本。重传会扣除额外传输。旧记录无关联、缺基线、未回取、跨窗、失页、已知丢弃或满盘时不显示混合差值。原始流不直接当节省基线。pageUnique 只计首次由本进程返回的封装字节，不证明还原成功。coverage 保持未知，健康计数无法发现全部硬杀或末尾漏记。跨窗口、重启、授权中断会缺数据。
- Fast 与 Orca 没有确定跨层键，禁止相加。模型请求计费、实际节省、原生工具反事实、终端与直启拆分均未知。旧授权、Docs、自有宿主日志独立。无行、硬杀、压力降级和观测丢失不能解释成零消费。受预算保护的同步追加仍有文件系统尾延迟风险，默认关闭。
