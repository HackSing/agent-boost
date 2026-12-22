# 收尾记录：修复治本 Stop 钩子漏识别 PowerShell 变量调用命令

## 改动路径

- scripts/plan_delivery_gate.py
- tests/test_plan_delivery_gate.py
- tests/test_plan_delivery_gate_powershell.py
- tests/test_plan_root_cause_replay.py

## 根因与修复说明

1. `scripts/plan_delivery_gate.py` 原 `_split_shell_segments()` 与 `plan_invocations()` 仅剥离 POSIX 环境变量赋值/`env` 并调用默认 POSIX 模式的 `shlex.split()`，且用 `Path(tokens[0]).name` 判断可执行名。因此 PowerShell 变量赋值/引用（`$py = '...'; & $py ...`）、`&` 调用符、`&$py` / `&'...'` 紧贴写法、`pwsh`/`powershell -Command` 包装、`py -3` 等参数以及 Windows 反斜杠路径（含跨平台解析时）均可能漏识别。
2. 同类入口核查：`_ORCA_BIN_RE` 与 `_SHELL_WRAPPER_RE` 原本使用 `^(?:.*/|\\)?`，在 Python 正则中无法匹配带盘符的 Windows 路径（如 `C:\Tools\orca.exe`、`C:\Windows\...\powershell.exe`），已统一改为对 `_basename(tokens[0])` 执行 `fullmatch`。`plan_root_cause_hook.py`（Stop / PreToolUse / Codex `CommandExecution`）均复用 `plan_delivery_gate.py` 入口，无需另改；`dsh_root_cause_plugin.mjs` 已直接用宽松正则识别 `harness.py plan create|amend` 并交由 Python 钩子裁决。
3. 最小修复：`plan_delivery_gate.py` 替换为单遍正则分词/分段 `_scan_shell_segments()`（引号感知分隔 `&&`/`||`/`;`/`|`/`\n`、保留 `"C:\Users\..."` 反斜杠与前导 UNC `\\host`、兼容反引号续行与转义、移除未使用的 `shlex`）、`_consume_ps_assignment()`（跟踪 `$py` / `${py}` / `$env:...` 单值赋值与 `(Get-Command python|py).Source`，遇到未知多 token 赋值清理旧绑定）、`_strip_shell_prefixes()`（剥离 POSIX 前缀及 `&`）、`_unwrap_shell_command()`（支持 `pwsh`/`powershell` 的 `-Command`/`-c`）、`_has_harness_plan_write()`（兼容引号包裹的 `harness.py` 与变量引用），并在 `plan_invocations()` 阻止 `-c`/`-m` 后续参数误判、在 `_named_plan_paths()` 统一 `_norm()`。

## 本机副本核对与同步

- 改动前 `packages/docs-harness/scripts/plan_delivery_gate.py`、`plan_root_cause_hook.py`、`context_budget_hook.py` 及 `dsh_root_cause_plugin.mjs` 与本机已安装副本（`C:\Users\freed\.docs-harness\hooks\` 与 `C:\Users\freed\.dsh\docs-harness\stop-hook-plugin.mjs`）字节级完全一致（`fc.exe /b` 无差异）。
- `node installer/cli.mjs install --host antigravity --module docs --json` 预览因 `.docs-harness/hooks/plan_delivery_gate.py` 为既有未纳管的不同内容副本而按 `exclusive` 保护策略拒绝覆盖（`operation_failed`）。
- 经用户确认后，改用仓库既有的 `host_hooks._ensure_hook_script()` 仅同步 `C:\Users\freed\.docs-harness\hooks\plan_delivery_gate.py`（未改动 `~/.gemini/config/hooks.json`、`~/.codex/hooks.json`、规则或插件配置；Antigravity、Codex、DSH 均指向该同一份副本，全部生效）。
- 按用户确认维持单文件，不拆分命令解析模块、不联动改动 8 个安装/打包清单。

## 验证命令与退出码

- `fc.exe /b packages/docs-harness/scripts/plan_delivery_gate.py C:\Users\freed\.docs-harness\hooks\plan_delivery_gate.py`（改前基线） -> 退出码 0（无差异）
- `fc.exe /b packages/docs-harness/scripts/plan_root_cause_hook.py C:\Users\freed\.docs-harness\hooks\plan_root_cause_hook.py`（改前基线） -> 退出码 0（无差异）
- `python -m unittest packages/docs-harness/tests/test_plan_delivery_gate.py packages/docs-harness/tests/test_plan_root_cause_hook.py packages/docs-harness/tests/test_plan_root_cause_replay.py -v`（改前基线） -> 退出码 0（Ran 24 tests in 2.643s, OK）
- `python -m unittest packages/docs-harness/tests/test_plan_delivery_gate.py packages/docs-harness/tests/test_plan_delivery_gate_powershell.py packages/docs-harness/tests/test_plan_root_cause_hook.py packages/docs-harness/tests/test_plan_root_cause_replay.py packages/docs-harness/tests/test_host_hooks.py packages/docs-harness/tests/test_host_codex_trust.py -v` -> 退出码 0（Ran 52 tests in 7.448s, OK）
- `python scripts/harness.py assets-check --target . --fast --json`（cwd: `packages/docs-harness`） -> 退出码 0（status: passed，违规 0 条、警告 1 条）
- `python scripts/check_docs.py` -> 退出码 1（`release sync --strict` 为 consistent；`assets-check --target . --strict` 违规 0 条，仅因 `scripts/plan_delivery_gate.py` 已有 657 行红线并净增 97 行至 754 行触发 1 条 `structure.size` WARN）
- `python contracts/check.py` -> 退出码 1（`node contracts/probe.mjs` 在本机 Windows 触发既有原生断言 `Assertion failed: ncrypto::CSPRNG(nullptr, 0)`，exit 134，随后 `tempfile` 清理报错；与本次 Python 改动无关）
- `node installer/cli.mjs install --host antigravity --module docs --json`（预览） -> 退出码 0（返回 `ok: false, error: "operation_failed"`，调试确认为 `exclusive` 保护拒绝覆盖已有不同内容的 `.docs-harness/hooks/plan_delivery_gate.py`）
- `host_hooks._ensure_hook_script(repo, Path.home(), "plan_delivery_gate.py")` + 已安装副本复现与隔离 Stop 子进程冒烟 -> 退出码 0（`changed=True`；`REPRO=(True, ['docs/plans/zbuddy-mfg-tool-size-and-architecture.json'], [])`；`--dry-run` 返回 `(False, [], [])`；隔离日志与凭证路径的 `plan_root_cause_hook.py` 子进程返回 `decision: "continue"`）
- `fc.exe /b packages/docs-harness/scripts/plan_delivery_gate.py C:\Users\freed\.docs-harness\hooks\plan_delivery_gate.py`（同步后） -> 退出码 0（无差异）

## 验证层级

- focused_test / contract_adjacent（全部后台运行，无前台窗口）。
- 未修改 `docs/CODEMAP.md` 与 `CHANGELOG.md`（未新增对外模块/公开 API，本机钩子尚未重装发版）。
- 既有未跟踪目录 `packages/docs-harness/.docs-harness/runtime/` 不属于本次改动。

## 未覆盖项

- `scripts/plan_delivery_gate.py` 原有 657 行已超 600 行红线，本次净增 97 行触发 `assets-check --strict` 的 `structure.size` 警告；经用户确认维持单文件，后续如有需要另开任务整理拆分并同步安装/打包清单。
- `contracts/check.py` 在本机 Windows 下因 `node` 原生 `ncrypto::CSPRNG` 断言失败无法完成。
- 未覆盖任意动态 PowerShell 表达式（如 `Join-Path`、变量拼接字符串、跨命令持久会话变量及 `Set-Variable`）。

## 编码质量与复用自查

- **是否引入重复逻辑及依据**：否。初版曾并存 `_split_raw_segments` 与 `_tokenize_segment` 两套引号扫描循环，现已合并为单一 `_scan_shell_segments()`（由 `_SHELL_TOK_RE` 驱动）；`_ORCA_BIN_RE` 与 `_SHELL_WRAPPER_RE` 统一复用 `_basename()`；Stop、PreToolUse 与 Codex `CommandExecution` 继续共用同一套 `plan_invocations()` / `_split_shell_segments()` 入口。
- **新增抽象各自的职责**：`_basename` 跨平台取文件名；`_has_harness_plan_write` 做快速筛选；`_ps_var_key` 规范化 PowerShell 变量名（大小写不敏感）；`_scan_shell_segments` 引号感知分段与分词并保留 Windows 反斜杠/UNC；`_consume_ps_assignment` 跟踪或清理单命令内的变量绑定；`_strip_shell_prefixes` 剥离 POSIX env 前缀与 PowerShell `&`；`_unwrap_shell_command` 解包 `sh`/`bash`/`pwsh`/`powershell` `-c`/`-Command`。
- **体量评估**：`scripts/plan_delivery_gate.py` 沿用随宿主单文件分发的部署约束（避免为单次修复扩改 8 个安装/打包文件），新增函数均在 30 行以内且职责单一。
