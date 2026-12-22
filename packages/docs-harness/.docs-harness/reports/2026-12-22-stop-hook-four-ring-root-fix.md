# 收尾记录：治本 Stop / PreToolUse 钩子四环根治与全宿主回执闭环

## 改动路径

- `scripts/plan_delivery_gate.py`
- `scripts/plan_root_cause_hook.py`
- `scripts/dsh_root_cause_plugin.mjs`
- `tests/test_plan_delivery_gate_powershell.py`
- `tests/test_plan_root_cause_hook.py`
- `tests/test_plan_root_cause_replay.py`
- 本机全局同步：`C:\Users\freed\.docs-harness\hooks\plan_delivery_gate.py`、`C:\Users\freed\.docs-harness\hooks\plan_root_cause_hook.py`、`C:\Users\freed\.dsh\docs-harness\stop-hook-plugin.mjs` 及全量 15 个下游接入项目（`15/15 zero-drift`）

## 验证命令与退出码

- `python -X utf8 -m unittest tests/test_plan_delivery_gate.py tests/test_plan_delivery_gate_powershell.py tests/test_plan_root_cause_hook.py tests/test_plan_root_cause_replay.py` -> 退出码 0（Ran 30 tests in 4.314s, OK）
- `python -X utf8 -m unittest tests/test_host_hooks.py tests/test_host_codex_trust.py tests/test_context_budget_hook.py` -> 退出码 0（Ran 31 tests in 8.305s, OK）
- `python -X utf8 scripts/harness.py assets-check --target . --fast --json` -> 退出码 0（status: passed，0 failures，2 file-size warnings）
- 真实失败会话切面子进程回放 + `fc.exe /b` 6 组字节级一致性校验 -> 退出码 0（`ALL_SYNC_AND_LIVE_REPLAY_CHECKS_PASSED`）
- 全量 15 个下游接入仓库批量 `project upgrade --host skip --apply` 与二次预览校验 -> 退出码 0（`ALL 15/15 DOWNSTREAM PROJECTS ZERO-DRIFT`）

## 验证层级

- `focused_test`、`contract_adjacent`、`local_runtime`（全部后台运行，无前台窗口）。

## 未覆盖项

- 上游与 15 个已同步下游仓库均未自动 `git commit` / `git push`。
- `scripts/plan_delivery_gate.py` 与 `scripts/plan_root_cause_hook.py` 因跨宿主单文件部署约束保留在原单文件内（文件总行数超 600 行触发 `structure.size` WARN，所有修改/新增函数均 ≤60 行）。

## 编码质量与复用自查

- **① 有无引入重复逻辑及依据**：无，Python 与 DSH 统一收口至 `plan_delivery_gate` 单一语法分段、回执提取与成对凭证签发真源。
- **② 新增抽象各自的职责**：`_flush_scan_buf` / `_can_open_subshell` / `_resolve_ps_assignment` 处理代码块与子表达式分段解包；`_append_receipt_paths` 隔离多段 JSON 回执；`_expand_managed_plan_companions` 成对签发受管 `.json`+`.md`；`_is_injected_challenge_entry` 与 `_collect_agy_and_claude_results` 锚定注入补查头并归一化全宿主命令执行结果。
