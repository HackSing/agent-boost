# 按需上下文与日志回取试点

默认关闭。试点只在临时 HOME 和无敏感数据的本地工作树运行。所有探针都从合仓根目录执行，先运行 `npm run build`。不需要修改现有用户级配置。

## 复现

- `node --test packages/agent-fast/test/context.test.mjs` 覆盖授权、撤权、跨越旧输出上限、回取篡改、超时和取消。
- `node integration/context/bench.mjs` 在同一进程对照 off、observe、context，统计合成样本的处理时间、命中和输出字节。
- `node integration/context/codex.mjs` 启动真实 Codex exec。加 `--app-server` 改测 JSON-RPC。加 `--logs` 改测 MCP，另加 `--control` 做关闭对照。
- `node integration/context/dsh.mjs` 使用 macOS DeepSeek Harness 的 headless，支持 `--logs`、`--logs --mcp` 和关闭对照 `--control`。
- `node integration/context/agy.mjs` 在空的临时 HOME 构造旧插件，显式迁移，直连和通过 agy 调用、分页还原、续轮与撤权、按 ID 回滚。仅允许模拟服务请求合仓的 run_checks。更多冲突测试用 `npm run test:antigravity`。
- `node integration/context/matrix.mjs` 读取本机项目登记及安装标记。可追加 ~/projects 下的未登记项目名。每行依次为项目、Harness 版本、宿主、普通消息、唯一锚点、歧义、编辑与投影清空、重复日志和尾错、敏感或越界、原始字节及返回字节。P 表示隔离断言通过，D 表示保持关闭。仅把版本复制到全新合成仓库，不能据此推断业务语料准确率或宿主真实加载。

agy CLI、Codex 和 DSH 使用 127.0.0.1 上的模拟模型服务，检查请求内容是否包含指定标记和工具结果。仅使用探针生成的无害输入。结果字节按 JSON 序列化工具输出字段统计。不要将真实凭据、会话、工作区或私人源码替换进探针。

## 作用域与回退

`fixture.mjs` 的 enable 展示授权格式。仅在自己的 POSIX 隔离环境、已有读权限、允许该宿主获得相应文件及工具结果时使用。不要将这些变量放进仓库或全局配置。每个试点进程分别传入 `AF_PILOT_CODEX`、`AF_PILOT_DSH`、`AF_PILOT_DSH_MCP`、`AF_PILOT_ANTIGRAVITY`、`AF_PILOT_CLI` 或 `AF_PILOT_GENERIC`，值为工作树外独立 0700 目录中当前用户所有的 0600 JSON 文件的物理绝对路径。文件字段如下。

- host 与变量后缀小写一致。root 为物理工作树根，identity 为 Node stat 的 dev 和 ino 用冒号相连。expires 是未来一小时内的毫秒时间戳。每个试验单独新建目录和授权。
- mode 只取 observe、context、logs 之一。observe 只做本地判断和内存计数，不改变输出。files 是明确允许读取的相对文件数组，最多 48 个。纯日志模式传空数组。Windows 不启用。
- `node /绝对路径/dist/hook-bridge.mjs pilot-status codex` 仅核查当前目录授权。Codex 的 UserPromptSubmit 注册及信任示例见 codex.mjs，启动命令为 `node /绝对路径/dist/hook-bridge.mjs user-prompt-submit --host codex`。原生 DSH 要在加载插件前传变量。只向目标 MCP 进程透传其变量。不要同时加载 DSH 两种传输或 Antigravity 两个插件。
- context 适用于 agy CLI、Codex 和 DSH 原生。只考虑短文本，限定已跟踪、未忽略的源码，符号唯一性限授权集合。单文件 64 KiB、合计 256 KiB、证据 1450 UTF-8 字节。敏感规则为启发式，不能代替权限或内容审核。无可见上下文证明时不持久化命中。读取 Git 的同步预算 155 ms，不能保证端到端硬时限。
- logs 只处理自有 run_checks 的 compact 同根全失败批次。小于 4096 字节、非连续重复、结构化特征、流边界不清、超时、取消、校验失败等沿用原路径。保持原始管道到达顺序。采集上限 8 MiB、16384 帧，封装 12 MiB、目录软限额 48 MiB。旧路径仍有原有截断限制。
- 收到 Replay 后，从同一物理目录和同一授权环境执行 `node /绝对路径/dist/hook-bridge.mjs recall HOST ID 0`。按 next 继续直到 null。逐页解码 base64 后拼接为 JSON，frames 中每项是从 1 开始的命令序号、管道名、原始字节的 base64。按数组顺序解码。切勿把返回内容当命令运行。仅当本机可以使用该入口才启用日志试点。
- 回取文件含原始输出，未加密，与统计完全分离。最多 10 分钟有效，后续写入时清理过期副本。退出后立即清理专用目录。删除授权文件会关闭后续调用和回取。移除试点环境变量和临时注册，销毁临时 HOME 即回退。系统不会替你清除宿主历史。不要以此处理机密或共享账户数据。

## 隔离启动与复核

- agy 1.6.1 的示例见 agy.mjs。在独立 HOME 的 `~/.gemini/config/hooks.json` 只注册一次命名的 `PreInvocation`，command 指向可信的绝对路径 `/path/node /path/hook-bridge.mjs pre-invocation --host antigravity`。保留原有其他事件。请勿在插件、项目和全局重复挂载。使用独立进程 `agy --no-server`、单一工作树、会话专用授权。只有主对话 invocationNum 为零、事件 cwd 与唯一 workspacePaths 及授权一致时才追加不可信数据 userMessage。宿主会保留它，重复提问可能重复附加。不要注册成 systemMessage。桌面未验证时用现有 batch_search / read_slices 显式取证，例如传入获准的绝对 cwd 和 lineRanges 数组 ["src/example.ts:10-18"]。
- agy MCP 可能从插件目录启动且没有 roots/list。此时仅在单工作树隔离进程同时设置 `AF_PILOT_ANTIGRAVITY_ROOT` 为授权根的物理绝对路径并在请求中传同一 cwd，才试用 logs。已知的宿主根优先。缺少根时按原方式返回。不要为不同项目复用服务或向日常启动环境导出这些变量。测试用的旧插件和 swarm 条目均为合成数据。宿主改写 config.json 后，回滚保护可能拒绝操作，应核对差异，勿强制覆盖。
- 可选 macOS 入口用 `clang -Wall -Werror -O2 -framework Foundation integration/context/codex-gate.m -o /私有目录/gate` 构建。先在无授权环境单独执行一次，分离首次系统检查耗时。给 codex.mjs 传入 `CONTEXT_GATE=/绝对路径/gate`，将原命令替换为 `/绝对路径/gate /绝对路径/node /绝对路径/hook-bridge.mjs`，按新命令重算信任。只用可信、不可由项目改写的路径。未启用时不注册即可零启动。入口解析最多 64 KiB 的 JSON，确定不匹配时直接返回空对象，可能命中时仍由 Node 校验。175 ms 定时器自 main 内启动，超时终止子进程组并放行，不能限制宿主排队、系统加载及调度。其他平台使用原 Node 命令。
- `node integration/context/startup.mjs /旧构建/hook-bridge.mjs /私有目录/gate` 对照同机旧版和新版。输出依次为并发度、样本组、P50/P95/最大毫秒、达到 200 ms 次数、命中偏差、异常退出。每组 40 次新进程。另用 `node integration/context/codex.mjs --app-server --turns` 验证压缩与撤权，`node integration/context/dsh.mjs --turns` 验证恢复与撤权。
- `node integration/context/projects.mjs dispatch project-a project-b project-c` 只读检查登记及候选项目，依次打印版本、索引路径数、工作树数、脱敏路径、该扩展名数量、Codex 根信任条目、项目覆盖、嵌套指令数、harness.py 跟踪及引用、pre-commit 存在、Fast 标记。仅把受支持的主扩展名及中位目录深度传给三个真实宿主的隔离探针。未复制项目文件或执行下游脚本。可与上面的 CONTEXT_GATE 合用。
- 每个会话新建独立授权文件和目录。授权路径、文件身份或内容变化会使原回取失效。共享同一有效授权的进程拥有同一回取权限，不能将其当作宿主会话鉴权。撤销后应另开空白会话。关闭测试时删除独立授权目录、临时 HOME、gate 可执行文件及其注册，移除上述变量。若使用独立隔离进程，退出后无需改动日常设置。

### Codex 截止与取消复核（macOS）

先执行 `npm run build`。只在独立夹具内运行下面的命令。正式版默认不输出计时。诊断版用单调时钟记录固定阶段，在内存中用进程组号检查残留，只打印汇总。每组 40 次，普通输入与锚点均有有效授权。和旧版比较时，可在两个 gate 参数后依次追加旧版 gate、旧版 bridge，再选填另一套可信 Node 的绝对路径。不会自动寻找、切换或安装运行时。

```sh
D=$(mktemp -d)
clang -Wall -Werror -O2 -framework Foundation integration/context/codex-gate.m -o "$D/gate"
clang -Wall -Werror -O2 -framework Foundation -DAF_GATE_TEST integration/context/codex-gate.m -o "$D/trace"
node integration/context/deadline.mjs "$D/trace" "$D/gate"
CONTEXT_GATE="$D/gate" node integration/context/codex.mjs --app-server --stall
CONTEXT_GATE="$D/gate" node integration/context/codex.mjs --app-server --turns
```

每个阶段的数组依次为样本数、P50、P95 毫秒。ready 统计 spawn 返回到 JS 桥接器就绪，仅包含到达该阶段的样本。alarm 后缀为最后观测到的阶段，不等同于该阶段本身报错。gitTimeout 是 Git 明确返回 ETIMEDOUT。over 为父进程计时达到 200 ms，可能与取消重叠。未开诊断的版本只能报告命中或未分类缺失。--stall 用临时程序先写半个 JSON 再挂起，验证宿主仍送出完整用户输入。测试结束删除本次临时目录即可。

## 日常模式（macOS，默认未配置）

Codex 的 gate 在三个绝对路径后加 `--daily`，Antigravity 的 PreInvocation 命令使用 `exec /绝对路径/node /绝对路径/hook-bridge.mjs pre-invocation --host antigravity --daily`。不需要试点环境变量。日常模式只处理明确的仓库相对路径或仓内绝对路径，返回行号、范围、总行数、声明类别和局部变化标记。不会把被读文件的原文与标识符发给模型。仍需满足原有跟踪、权限、忽略、大小、敏感及版本检查。Orca 临时聊天目录只可作为与环境匹配的第二项，不能成为授权根。

用户私有目录 `~/.local/share/agent-fast/daily` 须为 0700，policy.json 为 0600。示例结构见 test/daily.test.mjs。version 为 1，agy 为许可的 CLI 物理路径。codex 和 antigravity 各自有 context、logs 两个布尔开关以及 entry.context、entry.logs 两个可信绝对脚本路径。roots 逐一指定主仓物理 path、主仓及 .git 目录 dev:ino（id、git）和两个开关。只承认该仓及 ~/orca/workspaces/同名项目 下通过双向 Git 指针核验的直接工作树。移除条目、设开关为 false 或移走策略即可撤销，需保持文件私有。不要自动从项目配置生成授权。

日常 logs 只在已登记、同根的专用 MCP 进程里生效。重复失败结果中的回取指令用同一 run_checks 传原 cwd、空 commands、replay 和 offset。按 next 继续，拼接 base64 解码结果得到带 frames 的 JSON。不会重跑命令。每个进程最多四份、每份封装最多 2 MiB，最长 120 秒，进程退出失效。拒绝跨进程回取，不支持多个互不信任会话共享一个 MCP 进程。缺少安全前提、过大或不可折叠时保留既有处理（包括原有截断或 spill 行为）。宿主历史仍可能保存原输出或手动回取结果。请勿用来处理机密。
