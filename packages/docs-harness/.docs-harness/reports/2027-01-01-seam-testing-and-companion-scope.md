<!-- docs-harness:report-skeleton/v2 -->
# 收尾记录：seam-testing-and-companion-scope

## 改动路径

- `AGENTS.md`
- `docs/contracts.md`
- `docs/runtime-verification/README.md`
- `docs/testing.md`
- `evals/evals.json`
- `plan-templates/levels/brief.json`
- `plan-templates/levels/full.json`
- `plan-templates/profiles/architecture.json`
- `plan-templates/profiles/backend-service.json`
- `plan-templates/profiles/bugfix.json`
- `plan-templates/profiles/frontend-ui.json`
- `plan-templates/profiles/migration-release.json`
- `scripts/agent_prompt.md`
- `scripts/host_rules.py`
- `scripts/plan_amend.py`
- `scripts/plan_delivery_gate.py`
- `scripts/plan_root_cause_hook.py`
- `scripts/plan_selection.py`
- `scripts/report_check.py`
- `scripts/runtime_init.py`
- `scripts/runtime_packet.py`
- `tests/test_agent_prompt_verification.py`
- `tests/test_host_hooks.py`
- `tests/test_plan_root_cause_replay.py`
- `tests/test_report_check.py`
- `tests/test_gate_hardening.py`

## 验证命令与退出码

- `PYTHONUTF8=1 python scripts/harness.py self-test --target . --json` -> 退出码 0（11 项全部 passed）
- `PYTHONUTF8=1 python scripts/harness.py release sync --target . --strict --json` -> 退出码 0（6 处真源与 CHANGELOG 均为 2.46.5 consistent）
- 受管块字节实测（`harness.managed_agent_block`）-> 退出码 0（LF=17,616 字节，CRLF=17,741 字节，距 18,000 上限余量 259 字节）
- `PYTHONUTF8=1 python -m unittest tests.test_evals tests.test_report_check tests.test_runtime_check tests.test_runtime_init tests.test_plan_lifecycle tests.test_plan_delivery_gate tests.test_plan_root_cause_hook tests.test_plan_root_cause_replay tests.test_agent_prompt_format tests.test_agent_prompt_verification tests.test_host_hooks tests.test_host_codex_trust tests.test_project_install tests.test_project_upgrade tests.test_usage_adherence` -> 退出码 0（229 项通过，3 项环境跳过，0 失败）
- `PYTHONUTF8=1 python -m unittest -v tests.test_gate_hardening` -> 退出码 0（3 项确定性漏洞加固回归全通过）
- `PYTHONUTF8=1 python -m unittest tests.test_agent_prompt_format tests.test_agent_prompt_verification tests.test_cli_surface.CliSurfaceTest.test_prompt_surfaces_carry_input_schemas_and_managed_blocks_synced` -> 退出码 0（21 项通过）
- `npm run test:installer` -> 退出码 1（归因：environment / pre_existing；所有多宿主 Docs/Fast planner 组合与 replay 用例全部通过，失败项均来自 Windows 非管理员 `symlink` EPERM、`dist/agent-fast.mjs` POSIX 斜杠正则及本地未编译 `packages/agent-fast/dist`，与本次改动无关）
- `PYTHONUTF8=1 python scripts/harness.py report closeout --target . --path .docs-harness/reports/2027-01-01-seam-testing-and-companion-scope.md --strict --json` -> 待下文一键总检确认退出码 0

## 验证层级

- `focused_test`（L2 聚焦回归 + 确定性反例回归 + L1 控制器/合同/资产严格检查）

## 未覆盖项

- 真实模型新会话行为评测：`evals/evals.json` 新增的 7 条行为用例已通过 `test_evals.py` 结构与标签守卫，但在真实对话中对比升级前后模型漏改率与接缝测试质量需在新会话手工运行。
- 本机用户目录全局规则与钩子尚未自动刷新：本次仅更新源码，未修改用户本机 `~/.gemini/config/rules/` 或 `~/.docs-harness/hooks/`，待确认后执行显式宿主升级即可自动无损同步。
- 根仓库 `npm run test:installer` 中 Windows `symlink` 与未构建 `packages/agent-fast/dist` 相关的环境型失败未在 Linux/CI 环境复跑。
- 既有基线说明：`packages/docs-harness/.docs-harness/config.json` 原本停留在 `2.46.4`（Codex 审查前已存在的历史漂移），本次未越界改动版本号或发版流程。

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否；复用既有 `plan_selection_contract_fingerprint`、`_expand_managed_plan_companions`、`runtime_packet.text` 与 `report_fields` 五项基础统计口径，无复制实现。
- **新增抽象各自的职责**：`report_check._managed_placeholder_issues` 专责拦截受管 v2 骨架未替换占位符与空章节；`runtime_packet.is_unfilled_placeholder` 专责识别 `runtime init` 原始占位符且不误伤合法 HTML/泛型；`plan_delivery_gate._pending_matches_targets` 专责绑定补查 pending 与目标方案身份；`host_rules.KNOWN_MANAGED_RULE_SHA256` 专责登记历史受管规则归一化指纹以支持保护性自动升级；`tests/test_gate_hardening.py` 独立承载四类确定性校验反例回归。
- **测试接缝与真实载荷自查**：`tests/test_gate_hardening.py` 直接调用真实 `runtime init` 生成完整原始骨架并原样喂回 `runtime check`（确认占位符被拦、补齐含 HTML/泛型内容后通过），调用真实 `plan select` 输出篡改后喂回 `plan create`（确认被拒），以及在 `report init` 生成的真实 v2 骨架上半填后喂回 `report check`（确认被拒且追加新段时旧段无法代过）。
- **产品伴生面联动自查**：按“测试接缝闭环 + 方案横向防漏 + 门禁防空转”统一产品规则，同步覆盖受管入口（`agent_prompt.md`/`AGENTS.md`）、条件式补查钩子（`plan_root_cause_hook.py`）、全部 7 个方案模板、`report init`/`check`、`runtime init`/`check`/`packet`、宿主旧规则保护性升级（`host_rules.py`）、7 个行为评测用例（`evals/evals.json`）及三份文档（`testing.md`/`contracts.md`/`runtime-verification/README.md`）；本次不动 `VERSION`/`CHANGELOG.md`（非发版任务）、不动 `plan-template/v3` schema 与 `report_fields()` 5 项统计口径（保护存量与 `usage_report.py` 兼容）、不重写根安装器事务系统（交由独立演进）。
