# 收尾记录：stop-hook-deterministic-gate

## 改动路径

- `packages/docs-harness/scripts/plan_root_cause_hook.py`
- `packages/docs-harness/scripts/plan_delivery_gate.py`
- `packages/docs-harness/scripts/dsh_root_cause_plugin.mjs`
- `packages/docs-harness/scripts/host_hooks.py`
- `packages/docs-harness/scripts/host_hook_targets.py`
- `packages/docs-harness/scripts/host_rules.py`
- `packages/docs-harness/scripts/agent_prompt.md`
- `packages/docs-harness/AGENTS.md`
- `packages/docs-harness/docs/CODEMAP.md`
- `packages/docs-harness/CHANGELOG.md`
- `packages/docs-harness/tests/test_plan_root_cause_hook.py`
- `packages/docs-harness/tests/test_plan_delivery_gate.py`
- `packages/docs-harness/tests/test_plan_root_cause_replay.py`
- `packages/docs-harness/tests/test_host_hooks.py`
- `packages/docs-harness/tests/test_host_codex_trust.py`
- `installer/planner-docs.py`
- `installer/planner.mjs`
- `contracts/shared.json`
- `contracts/check.py`
- `contracts/probe.mjs`
- `integration/coexist.py`
- `integration/investigation/check.py`
- 本机宿主同步：`~/.docs-harness/hooks/plan_root_cause_hook.py`、`~/.docs-harness/hooks/plan_delivery_gate.py`、`~/.gemini/config/hooks.json`、`~/.gemini/config/rules/docs-harness-workflow.md`、`~/.codex/hooks.json`、`~/.codex/AGENTS.md`、`~/.dsh/docs-harness/stop-hook-plugin.mjs`、`~/.dsh/AGENTS.md`

## 根因与修复摘要

1. 根因一（无关旧方案短路与凭证连带误签）：`plan_delivery_gate.py` 原 `discover_workspace_plan_files` 会在任意查过代码的轮次扫工作区 1–2 小时内未提交方案文件，导致另一会话刚复核的无关方案把新对话直接短路为 `verified_plan_artifact`，并在复核 A 方案时连带给仓库里未审方案 B 签发凭证。
2. 根因二（猜正文正则持续打补丁与源头规则脱节）：自由文本猜词（口头方案、证据矛盾、机器人长文本猜词）反复漏检/误拦；同时受管规则未要求正式可开工方案先落盘。
3. 根因三（全局 `PreToolUse` 空转与分类漏洞）：Antigravity/Claude/Codex 全局注册 `PreToolUse` 在每条普通命令上冷启动 Python 并全量读 transcript（320 次 0 拦截）；同轮顺手更新 `INDEX.md`/`CHANGELOG.md` 误判为 `edited_code`、非 `plans/` 确认型评审文档和无路径计划工具漏检、DSH 插件分类逻辑与 Python 分叉。
4. 治本修复：移除工作区旧方案扫描与全部猜词正则；收口确定性方案与非代码索引文档分类真源（`is_non_code_doc_path`），仅签发本轮实际待复核方案凭证；对齐 DSH 插件分类并保留其内存预过滤；`PreToolUse` 非交付命令不读 transcript；撤掉 Antigravity/Claude/Codex 全局 `PreToolUse` 注册并在升级时平滑清理历史受管项（保留第三方配置）；在 `agent_prompt.md`、`AGENTS.md` 与 `host_rules.py` 要求正式落地方案先落盘走硬门禁。

## 验证命令与退出码

- `python -X utf8 -m unittest tests.test_plan_root_cause_hook tests.test_plan_delivery_gate tests.test_plan_root_cause_replay tests.test_host_hooks tests.test_host_codex_trust`（`packages/docs-harness`）-> 退出码 0（49/49 通过）
- `python -X utf8 -m unittest tests.test_agent_prompt_format tests.test_agent_prompt_verification tests.test_asset_checks_semantics tests.test_assets_check` -> 退出码 0（45/45 通过）
- `python -X utf8 -m unittest tests.test_host_preflight tests.test_host_plugins tests.test_qoder_hook tests.test_context_budget_hook` -> 退出码 0（48/48 通过，2 skipped）
- `python -X utf8 -m unittest tests.test_structure tests.test_structure_check_semantics tests.test_report_check` -> 退出码 0（49/49 通过，2 skipped）
- `python -X utf8 -m unittest tests.test_project_upgrade tests.test_release_version_sync` -> 退出码 0（22/22 通过，2 skipped）
- `python -X utf8 -m unittest tests.test_project_install` -> 退出码 0（31/31 通过，1 skipped）
- `python -X utf8 -m unittest tests.test_project_preview` -> 退出码 0（2/2 通过）
- `python -X utf8 -c "import sys, tempfile; from pathlib import Path; sys.path.insert(0, 'contracts'); import check as c; tmp = tempfile.TemporaryDirectory(); c.check(Path(tmp.name).resolve())"` -> 退出码 0（33 tool cases in Python + Node, rule bytes, worktrees, Codex hooks）
- `node --test installer/test/planner.test.mjs` -> 15/17 通过（全部 6 宿主 docs/fast 组合与配置校验通过；仅 2 项既有 Windows 路径分隔符/symlink 权限用例失败，与本次改动无关）
- 本机 3 宿主同步与校验（Antigravity / Codex / DeepSeek Harness）：脚本 SHA-256 全部一致，Antigravity 与 Codex 均已移除受管 `PreToolUse` 且完整保留第三方钩子，`docs-harness-workflow.md` 已同步新规则，二次同步返回 `changed == []`（退出码 0）

## 验证层级

- `focused_test`、`local_runtime`、`package_or_install`

## 未覆盖项

- POSIX 专属集成套件（`integration/coexist.py` 在 Windows 下因 `Only the POSIX fixture isolates host discovery` 跳过；`integration/host-lifecycle/run.mjs` 与 `installer/test/transaction.test.mjs` 依赖 POSIX symlink 权限，在非开发者模式 Windows 上报 `EPERM`）；
- 外部 Orca 编排器在 Antigravity/Claude/Codex 工作节点上是否已内建 `worker_done` 方案核验，需在 Orca 实机编排流程中确认；
- 本机 Claude Code 未安装配置文件（`~/.claude/settings.json` 不存在），该分支已由单元测试覆盖但未做真实本机配置升级验证。

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否。Python 侧复用 `plan_delivery_gate` 单一真源函数（`is_plan_artifact_path`、`is_non_code_doc_path`、`extract_pre_tool_command`、`verify_plan_paths`）；`host_hooks.py` 新增 `_prune_managed_pre_tool` 供 Claude 与 Codex 共用清理历史受管 `PreToolUse`；DSH 零依赖 ESM 插件继续保持与 Python 同源的最小路径分类集合并通过 `contracts/check.py` 与 `test_fast_events_across_hosts` 交叉验证等价。
- **新增抽象各自的职责**：
  - `plan_delivery_gate.is_non_code_doc_path`：区分草稿/项目索引文档与业务代码，避免写方案时顺手更新目录绕过门禁；
  - `plan_delivery_gate.extract_pre_tool_command`：公开命令提取入口，供 `plan_root_cause_hook` 在读取对话记录前先判交付命令；
  - `host_hooks._prune_managed_pre_tool`：平滑移除历史版本遗留的受管 `PreToolUse` 条目同时保留第三方配置；
  - `dsh_root_cause_plugin.mjs` 内 `recordShellCommand` / `recordEditTool`：拆分 `recordToolCall` 保持单函数在 60 行结构阈值内。
