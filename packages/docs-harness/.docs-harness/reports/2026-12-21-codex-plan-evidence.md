# 收尾记录：Codex 真实方案写入与复核

## 改动路径

- scripts/plan_root_cause_hook.py
- scripts/plan_delivery_gate.py
- tests/test_plan_root_cause_replay.py
- tests/test_plan_delivery_gate.py
- CHANGELOG.md
- docs/CODEMAP.md

## 验证命令与退出码

- python -B -X utf8 -m unittest discover -s tests -p test_plan_root_cause*.py -> 退出码 0（15）
- python -B -X utf8 -m unittest discover -s tests -p test_plan_delivery_gate.py -> 退出码 0（9）
- python -B -X utf8 -m unittest discover -s tests -p test_host_hooks.py -> 退出码 0（19）
- python -B -X utf8 -m unittest discover -s tests -p test_host_codex_trust.py -> 退出码 0（7）
- python -B -X utf8 scripts/plan_root_cause_hook.py -> 退出码 0，前台用真实会话文件的历史截面向 CLI 传输 Stop 事件，后台核对 pending 路径和 SHA-256 结果。
- python scripts/harness.py runtime check --target . --packet .docs-harness/runtime/codex-plan-evidence/packet.json --json -> 退出码 0
- git diff --check -- scripts/plan_delivery_gate.py scripts/plan_root_cause_hook.py tests/test_plan_root_cause_replay.py tests/test_plan_delivery_gate.py docs/CODEMAP.md CHANGELOG.md -> 退出码 0

## 验证层级

- focused_test / local_runtime。证据 .docs-harness/runtime/codex-plan-evidence/evidence/run.log。CLI 回放取 2026-12-21 08:35:43.543Z 与 08:37:51.190Z 两个截止点，按真实会话原始行截取。不回放 shell 命令，不保留对话原文。
- 未修改前端代码。前端方案及验收用 Harness amend 修订，检查均通过。既有组件名命中产生计划可能已实施的提醒，核实后保持待实施。补跑实际 Stop 后人工核对展示模型、重试消费链与状态矩阵，按原轮次完成 pending 复核并再回放，结果为 verified_plan_artifact。

## 未覆盖项

- 未发版，未全量重装其他宿主。运行时依赖实际命令和可识别的结果或明确目标。无执行事件且没有可解析调用时，不根据文字引用或扫描工作区猜测写入。

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否。旧代码只取工具意图，间接 exec 丢失写入信息。现在在会话读取层提取 CommandExecution，命令意图和回执共用同一套 Harness 调用识别，按执行 cwd 和 target 解析输出，最后复用原判定、复核和哈希存储。没有新增模型、缓存、工作区扫描或针对特定用户文案的判定。
- **新增抽象各自的职责**：宿主适配仅提供本轮已完成命令，门禁模块识别落盘结果。两个脚本均超过 600 行，沿用原本随宿主独立安装的职责划分，避免额外部署依赖。已有未提交改动不纳入本次归因。
