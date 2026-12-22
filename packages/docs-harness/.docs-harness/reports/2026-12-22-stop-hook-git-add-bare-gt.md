# 收尾记录：修复治本 Stop 钩子误判 `git add` 与裸 `>` 符号

## 改动路径

- `scripts/plan_delivery_gate.py`
- `tests/test_plan_delivery_gate.py`
- `tests/test_plan_delivery_gate_powershell.py`

（注：工作区此前已有未提交改动 `scripts/plan_delivery_gate.py`、`tests/test_plan_delivery_gate.py`、`tests/test_plan_root_cause_replay.py`、`tests/test_plan_delivery_gate_powershell.py` 及报告 `2026-12-22-stop-hook-powershell-plan-call.md`，本次在其上增量修复，未提交、未推送、未覆盖本机全局或下游副本。）

## 根因与修复说明

1. **原根因**：`scripts/plan_delivery_gate.py` 的 `extract_shell_plan_writes()` 绕过已有引号感知分词器，直接在原始命令文本上执行 `_SHELL_REDIRECT_RE` 和 `_SCRIPT_WRITE_HINT_RE`。后者包含未锚定的裸 `>>?`、`\btee\b` 和 `\bcat\s+<<`，导致引号/注释/箭头/here-string/`2>&1` 中的 `>`（如 `<!-- docs-harness:plans-index:end -->`、`->`）与同一条命令里的 `git add -- docs/plans/...` 组合时被误判为 `is_write=True`。
2. **根因层修复**：
   - 将 `_scan_shell_segments()` 升级为单遍位置扫描 `_scan_shell_records()`（同时供 `plan_invocations()`、`_delivery_segment_tokens()` 与 `extract_shell_plan_writes()` 复用），识别 PowerShell here-string（`@'...'@` / `@"..."@`）、POSIX heredoc（`<<` / `<<-` 按行消费正文，避免正文内引号污染后续命令）、`<<<` here-string 操作符、行首或分隔符后的 `#` 注释（保留 `foo#bar` 词内 `#`）、fd 复制重定向（`2>&1` 等）以及真实文件重定向（`>`/`>>`/`>|`/`1>`/`2>`/`&>`/`*>` 等，并与命令参数分离）。
   - 从 `_SCRIPT_WRITE_HINT_RE` 移除裸 `>>?`、`\btee\b`、`\bcat\s+<<`，仅在真实脚本解释器（`python*`/`py`/`node`/`perl`/`ruby`）的内联代码（`-c`/`-e`/`-E`/`-p`/`--eval`/`--print`）或 stdin heredoc 正文中检测脚本写 API。
   - 新增 `_segment_command_writes()` 按真实命令段区分：`git` 只读/暂存/提交/补丁命令不判为写入；`tee`、`cp`/`mv`（仅取目的参数）、`sed -i`、`perl -i`、PowerShell `Set-Content`/`Add-Content`/`Out-File` 仅对真实目标参数判定方案写入；保留 PowerShell 变量展开（含重定向目标 `$out`）与 `pwsh -Command` / `sh -c` 解包。
   - 抽取共用 `_harness_plan_call()`，保持 `harness.py plan create/amend` 及 `--dry-run`/`--help` 既有契约，同时不漏掉同命令其他真实重定向段。
   - 在 `is_plan_artifact_path()` 中补齐 `_NON_CODE_DRAFT_RE` 排除，避免 `.docs-harness/inputs/plans/...`、`.docs-harness/reports/plans/...`、`.docs-harness/tasks/plans/...` 被误判为正式方案产物。
3. **同类字符串级误判排查结论**：
   - `write_file` / `edit_file` / `apply_edits` / `apply_patch` 写 `.docs-harness/inputs/`、`tasks/`、`reports/` 均走 `is_non_code_doc_path()` 跳过，不会误判为业务代码或方案；但原先若路径形如 `.docs-harness/inputs/plans/foo.json` 会误命中 `_PLAN_SUFFIX_RE`，本次已修复。
   - `brain/[^/]+/[^/]*plan[^/]*\.md` 可能误中含 `plan` 子串的文件名（如 `explanation.md`）；`_INLINE_PLAN_PATH_RE` 在 `git show HEAD:docs/plans/x.md` 下会带上 `HEAD:` 前缀（只影响只读引用 hint，不触发写入拦截）；`is_orca_dispatch_command()` 仍对原始命令跑正则（只影响 Orca 派发标记，不影响 `plan_artifact_gate`）；`dsh_root_cause_plugin.mjs` 不含裸 `>`/`_SCRIPT_WRITE_HINT_RE`，未受本问题影响（仅用宽松正则和 `includes("--dry-run")` 粗筛 `harness.py plan create|amend`）。以上未在本次扩改。

## 哈希与副本漂移记录（同步后已消除）

- 修改后 `packages/docs-harness/scripts/plan_delivery_gate.py`：`982` 行，SHA256 `6A95EE4B57C1AEA1C2FBD8B55F4470F0F445699F2A3DB3FD500F86A758C5D99B`
- 未改动 `packages/docs-harness/scripts/plan_root_cause_hook.py`：`644` 行，SHA256 `FB44C1925A0EF37436881AE53D45C37000B74963CB6F484379C0DB0FC74432FD`
- 本机全局同步后全部一致：`plan_delivery_gate.py`（`changed=True`，`6A95EE4B57C1AEA1...`）、`plan_root_cause_hook.py`（`FB44C1925A0EF374...`）、`context_budget_hook.py`（`EE0A1B3808997DEC...`）、`~/.dsh/docs-harness/stop-hook-plugin.mjs`（`53035EB3F0D3BD92...`），Antigravity 四条受管全局规则全部字节级一致，`agy-fast` 本地规则状态 `managed_current`，Antigravity/Codex/DSH 三个宿主的钩子配置均已启用且无过期受管 `PreToolUse` 条目。
- 14 个已初始化下游项目全部通过 `harness.py project upgrade --target <项目> --host skip --apply --json` 升级并复检：`14/14 zero-drift`（升级前确认全部 12 个旧版本项目脚本内容完全一致、2 个近新项目仅行尾与待修 `plan_delivery_gate.py` 差异且完全匹配 `HEAD`，`content-system` 与 `zbuddy-desktop` 受管文件均无未提交本地修改）。
  - 2 个仅更新 `plan_delivery_gate.py` 与 `.docs-harness/config.json`：`FreeDiving`、`zbuddy-desktop`
  - 12 个同步更新 8 个脚本/提示文件、`AGENTS.md` 受管块与 `.docs-harness/config.json`：`ai_study`、`antiwave`、`content-system`、`dispatch`、`dsh`、`dsh-buddy`、`memware`、`memware-cloud`、`opc-skills`、`suiyi`、`zbuddy-mini-program`、`zbuddy-mobile`
  - 注：13 个 git 仓库返回退出码 `3` 属预期状态（`status: needs_delivery`, `delivery_status: pending_commit`），升级后已写入工作树但未替各仓库提交。
- 后续按用户确认在 `D:\Project\dsh-plugin` 根目录执行 `harness.py project init --target D:\Project\dsh-plugin --host skip --apply --json` -> 退出码 0（`status: installed`，二次预览 `changes: []`，两份核心钩子脚本哈希与本仓完全一致；已有方案、报告和原型文件全部保留；3 个子插件目录未改动）。至此本机全局 + 15 个接入项目全部零漂移。
- 未触碰项（非下游漂移副本）：`D:\Project\docs-harness`（独立旧源码仓库 `a4a34ad`，指向 `HackSing/docs-harness`）、`D:\Project\agent-boost\scripts\harness.py`（主仓根启动包装器）。
- 实际 `stop-hook.jsonl` 第 365 行复核：`2026-12-22T03:53:44Z`，`decision: "continue"`，`reason_code: "plan_artifact_gate"`（会话哈希 `4a5d2f7d7102`）。

## 验证命令与退出码

- `python -m unittest packages/docs-harness/tests/test_plan_delivery_gate.py packages/docs-harness/tests/test_plan_delivery_gate_powershell.py packages/docs-harness/tests/test_plan_root_cause_hook.py packages/docs-harness/tests/test_plan_root_cause_replay.py packages/docs-harness/tests/test_host_hooks.py packages/docs-harness/tests/test_host_codex_trust.py -v` -> 退出码 0（`Ran 53 tests in 8.662s, OK`）
- `python scripts/harness.py assets-check --target . --fast --json`（cwd: `packages/docs-harness`） -> 退出码 0（`status: passed`，违规 0 条，警告 4 条均为 `structure.size`）
- 词内 `#` 与注释边界冒烟 -> 退出码 0（`smoke OK`）
- 全局钩子同步与 14 个下游项目批量升级 + 二次预览零漂移校核 -> 全局 4/4 一致，下游 `14/14 zero-drift`（13 个 git 仓库升级命令按预期返回退出码 3：`pending_commit`，`dsh` 无 `.git` 返回 0）
- 实时已安装全局 `plan_root_cause_hook.py` 子进程冒烟（`git add` + here-string 注释返回 `{}`；`echo > docs/plans/real.md` 返回 `continue`） -> 退出码 0（`ALL GLOBAL SMOKE CHECKS PASSED`）
- `node installer/cli.mjs doctor --host antigravity|codex|dsh --module both|docs --json` -> 退出码 1（`operation_failed`，未影响已直接核实的钩子与规则一致性）

## 验证层级

- focused_test / live_hook_smoke（全部后台运行，无前台窗口，未提交、未推送任何仓库）。

## 未覆盖项

- `scripts/plan_delivery_gate.py`（657→982）、`tests/test_plan_delivery_gate.py`（556→607）、`_scan_shell_records`（67 行）、`_segment_command_writes`（83 行）触发 `assets-check` 的 4 条 `structure.size` 警告；沿用既有单文件部署约束未拆模块。
- 未覆盖任意动态 PowerShell 表达式（如 `Join-Path`、变量拼接命令字符串、跨命令会话变量）及 `git mv` 移动目标检测。
- `node installer/cli.mjs doctor` 在本机返回 `operation_failed`，未在本任务内深挖 `installer` 诊断脚本；`contracts/check.py` 未重跑（本机 Windows `node` 原生 `ncrypto::CSPRNG` 断言失败）。
- 本仓与 13 个已升级下游 Git 仓库均未自动提交或推送，待用户确认。
