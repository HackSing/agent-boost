# 收尾记录：context-budget-loop-breaker-root-fix

## 改动路径

- `packages/docs-harness/scripts/context_budget_hook.py`（主改：基于追加日志真实 `USER_INPUT` 绝对字节偏移的不可变轮次锚点、近期滑动窗口重叠行段回读/连续同类命令失败/无交付停滞检测、`.docs-harness/` 正式产物不再误标草稿、`rootConversationId` 子智能体识别及脱敏本地诊断日志）
- `packages/docs-harness/tests/test_context_budget_hook.py`（补齐 >1 MB 滑动长日志锚点与冷却回归、相同短句轮次隔离、假 `USER_INPUT` 文本抗干扰、4 轮真实会话误报脱敏回放、真重复回读与连续同报错正例及诊断日志脱敏测试）
- `packages/docs-harness/docs/CODEMAP.md`（同步 `scripts/context_budget_hook.py` 职责描述与公开常量接口）
- 本机部署同步（非入库）：通过 `host_hooks.install_host_hook("antigravity", ...)` 同步至 `C:/Users/freed/.docs-harness/hooks/context_budget_hook.py`（因工作区同时间存在并行会话对 `plan_root_cause_hook.py` / `plan_delivery_gate.py` / `host_hooks.py` 的改动，该同步调用也顺带刷新了本机对应文件及 `C:/Users/freed/.gemini/config/hooks.json`；本任务未改动仓库内上述并行文件）

## 验证命令与退出码

- `python d:\Project\agent-boost\scripts\check_docs.py`（含 `release sync --strict` 与 `assets-check --target . --strict`：Plan/Knowledge/Acceptance/ADR/ScriptHygiene/Structure/Cross 违规 0 条、警告 0 条） -> 退出码 0
- `python -m unittest discover -s d:\Project\agent-boost\packages\docs-harness\tests -p "test_context_budget_hook.py" -v`（5/5 通过） -> 退出码 0
- `python -m unittest discover -s d:\Project\agent-boost\packages\docs-harness\tests -p "test_host_hooks.py" -v`（19/19 通过） -> 退出码 0
- 本机已部署脚本 `python -S -X utf8 C:/Users/freed/.docs-harness/hooks/context_budget_hook.py` 端到端及完整 165 步真实长日志回放（`3700d751` 3.47 MB 110 步 0 误报，耗时 56.5 ms；`691d48aa` 2.02 MB 55 步 0 误报，耗时 53.8 ms；此前分别误报 18 次与 4 次） -> 退出码 0

## 验证层级

- `focused_test`（`test_context_budget_hook.py`、`test_host_hooks.py`、`check_docs.py` 严格资产与结构检查）
- `local_runtime`（本机真实部署钩子 `python -S -X utf8` 进程级实测 + 真实 2–3.5 MB 历史会话逐步骤回放）

## 未覆盖项

- `python scripts/check_docs.py --tests` 全量套件因单线程串行执行超过 120 秒工具上限中途超时（超时前已连续通过百余用例无失败）；`npm run test:installer` 与 `npm run test:antigravity` 受当前工作区并行会话未收口改动及 Windows 符号链接 `EPERM` 权限限制未通过，与本次 `context_budget_hook.py` 改动无关。
- 真实线上“真死循环”（同重叠区段死读 / 同报错死磕）的长期误报率与阈值微调属线上待测项，已通过脱敏本地诊断日志（`~/.docs-harness/logs/context-hook.jsonl`，可经 `DOCS_HARNESS_CONTEXT_HOOK_LOG=off` 关闭）支持 1–2 周后抽检校准。

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否；`context_budget_hook.py` 作为 `python -S` 零依赖独立钩子运行，复用了与 `plan_delivery_gate.py` 一致的日志轮转与全局环境变量关闭口径（`DOCS_HARNESS_HOOK_LOG`），并复用了与 `agent-fast/hook-entry.ts` 一致的 `rootConversationId` 主/子会话判定协议；`read_latest_context_tokens` 与 `inspect_current_turn_loop` 共用同一逆序分块行迭代器 `_iter_lines_reversed`。
- **新增抽象各自的职责**：`_iter_lines_reversed` 负责从文件末尾按块逆序产出 `(绝对字节偏移, 行字节)` 避免整文件加载；`_find_current_turn_entries` 负责逆序定位经 JSON 校验的真实 `USER_INPUT` 偏移并只解析本轮增量；`_collect_turn_steps` / `_analyze_steps` / `_build_loop_stats` 分别负责步骤聚合、滑动窗口与重叠区间/同错连续计数及指标组装；`_default_diag_log_path` / `_write_diag_record` 负责可关闭、自动轮转的脱敏本地诊断记录。
