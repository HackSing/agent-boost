# 收尾记录：same-chain-defect-audit

## 改动路径

- `AGENTS.md`
- `scripts/agent_prompt.md`
- `scripts/dsh_root_cause_plugin.mjs`
- `scripts/host_rules.py`
- `scripts/plan_delivery_gate.py`
- `scripts/plan_root_cause_hook.py`
- `tests/test_agent_prompt_verification.py`
- `tests/test_plan_root_cause_replay.py`

## 验证命令与退出码

- `$env:PYTHONUTF8='1'; Set-Location packages\docs-harness; python -m unittest tests.test_agent_prompt_format tests.test_agent_prompt_verification tests.test_host_hooks tests.test_plan_delivery_gate tests.test_plan_root_cause_hook tests.test_plan_root_cause_replay tests.test_project_upgrade tests.test_cli_surface.CliSurfaceTest.test_prompt_surfaces_carry_input_schemas_and_managed_blocks_synced` -> 退出码 0（共运行 88 项，86 项通过、2 项环境条件跳过）
- `$env:PYTHONUTF8='1'; Set-Location packages\docs-harness; python scripts/harness.py self-test --target . --json` -> 退出码 0（`status=passed`）
- `$env:PYTHONUTF8='1'; Set-Location packages\docs-harness; python scripts/harness.py release sync --strict --json` -> 退出码 0（`status=consistent`）
- `$env:PYTHONUTF8='1'; Set-Location packages\docs-harness; python scripts/harness.py assets-check --target . --strict --json` -> 退出码 0（`status=passed`，违规 0 条、警告 0 条）
- `$env:PYTHONUTF8='1'; Set-Location packages\docs-harness; python -c "import sys; sys.path.insert(0, 'scripts'); import harness, asset_checks; from pathlib import Path; b = harness.managed_agent_block(Path('.')); print('LF:', len(b.encode('utf-8')), 'CRLF:', len(b.replace('\r\n','\n').replace('\n','\r\n').encode('utf-8')), 'MAX:', asset_checks.MANAGED_PROMPT_MAX_BYTES)"` -> 退出码 0（`LF: 17837 CRLF: 17961 MAX: 18000`）

## 验证层级

- `focused_test`（88 项聚焦单测，2 项环境条件跳过，覆盖受管入口格式与预算、多宿主规则与 Stop 钩子、非代码产物及工作区外路径过滤、DSH 插件一致性、交付门禁、方案复核回放与项目升级同步）
- `package_or_install`（`self-test`、`release sync --strict`、`assets-check --strict`、`report closeout --strict`；另完成本机 Antigravity / Codex / DSH 宿主同步及 Windows 清单内全部 9 个下游项目升级写入）

## 未覆盖项

- 含本次未改动的 `tests/test_cli_surface.py` 全量运行时，`test_script_sources_fit_py39_tokenizer_chunks` 因仓库既有文件 `scripts/design_style_brief.py` 第 551 行超 511 字节失败（非本次改动引入，未顺手改动）
- 下游清单中 `avatanel` 在 Windows 未登记路径未处理；真实对话中触发修缺陷后模型自动输出同链路隐藏缺陷清单的端到端实测待新会话验证；各仓库改动均保持未提交状态

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否；Python 侧直接复用 `plan_delivery_gate.is_non_code_doc_path` 与 `_NON_PLAN_ARTIFACT_RE`，避免在 `plan_root_cause_hook.py` 重复定义路径过滤正则；DSH 侧同步保持 `dsh_root_cause_plugin.mjs` 对等过滤规则；`AGENTS.md` / `host_rules.py` 就地增强。
- **新增抽象各自的职责**：`plan_delivery_gate._is_outside_workspace` 与 `dsh_root_cause_plugin.isOutsideWorkspace` 各自负责判断编辑路径是否落在当前会话工作区之外（避免脑目录/外部临时文档误触发代码改动豁免）；`dsh_root_cause_plugin.normalizePath` 负责 `file://` 与锚点查询串剥离归一化。
