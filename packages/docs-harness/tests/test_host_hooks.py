"""多宿主防治标 Stop Hook：6 宿主配置、双协议运行时与 project init/upgrade 集成测试。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from harness_test_base import HARNESS, HarnessTestBase, ROOT  # noqa: E402
from host_hook_targets import (  # noqa: E402
    DSH_PLUGIN_ENTRY_ID,
    DSH_PLUGIN_REL_NAME,
    codex_command_hook_hash,
    dsh_plugin_script_path,
)
from host_hooks import (  # noqa: E402
    HOME_OVERRIDE_ENV,
    HOST_IDS,
    HostHookError,
    canonical_hook_script_path,
    inspect_host_hooks,
    install_host_hook,
    is_host_configured,
    reconcile_host_hook,
)
from host_rules import antigravity_rules_dir  # noqa: E402
from plan_root_cause_hook import (  # noqa: E402
    ANTIGRAVITY_CHALLENGE_REASON,
    CHALLENGE_REASON,
    evaluate_stop,
)


class HostHooksConfigTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        patcher = mock.patch.dict(os.environ, {"DOCS_HARNESS_SKIP_HOST_PLUGINS": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._tmp.cleanup)

    def test_all_six_hosts_install_detect_and_are_idempotent(self) -> None:
        # 预置既有设置，验证所有宿主写入均保留原有字段且幂等
        (self.home / ".gemini" / "config").mkdir(parents=True)
        (self.home / ".gemini" / "config" / "hooks.json").write_text(
            json.dumps({"other-hook": {"enabled": True, "SessionStart": []}}),
            encoding="utf-8",
        )
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / "settings.json").write_text(
            json.dumps({"language": "zh", "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": []}]}}),
            encoding="utf-8",
        )
        (self.home / ".codex").mkdir(parents=True)
        (self.home / ".codex" / "config.toml").write_text("[features]\nhooks = false\n", encoding="utf-8")
        (self.home / ".qoder-cn").mkdir(parents=True)
        (self.home / ".qoder").mkdir(parents=True)
        (self.home / ".zcode" / "cli").mkdir(parents=True)
        (self.home / ".zcode" / "cli" / "config.json").write_text(
            json.dumps({"theme": "dark"}), encoding="utf-8",
        )
        (self.home / ".dsh").mkdir(parents=True)
        (self.home / ".dsh" / "cordis.patch.yml").write_text(
            "# user patch\n[]\n", encoding="utf-8",
        )

        for host in HOST_IDS:
            self.assertFalse(is_host_configured(host, self.home), host)
            first = install_host_hook(host, ROOT, home_dir=self.home)
            self.assertEqual(first["status"], "configured")
            self.assertTrue(first["changed"], host)
            self.assertTrue(is_host_configured(host, self.home), host)
            second = install_host_hook(host, ROOT, home_dir=self.home)
            self.assertEqual(second["changed"], [], f"{host} should be idempotent")

        self.assertTrue(canonical_hook_script_path(self.home).is_file())
        # 验证保留原有字段且不再写入全局 PreToolUse
        agy = json.loads((self.home / ".gemini" / "config" / "hooks.json").read_text(encoding="utf-8"))
        self.assertIn("other-hook", agy)
        self.assertIn("plan-root-cause-challenge", agy)
        self.assertNotIn("PreToolUse", agy["plan-root-cause-challenge"])

        claude = json.loads((self.home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(claude["language"], "zh")
        self.assertEqual(claude["hooks"]["PreToolUse"], [{"matcher": "Bash", "hooks": []}])
        self.assertEqual(len(claude["hooks"]["Stop"]), 1)

        # 升级时自动平滑移除历史受管 PreToolUse，同时保留第三方 PreToolUse
        claude["hooks"]["PreToolUse"].append({
            "matcher": "Bash",
            "hooks": [{"type": "command", "command": "python3 ~/.docs-harness/hooks/plan_root_cause_hook.py", "timeout": 10}],
        })
        (self.home / ".claude" / "settings.json").write_text(json.dumps(claude), encoding="utf-8")
        pruned_res = install_host_hook("claude-code", ROOT, home_dir=self.home)
        self.assertTrue(pruned_res["changed"])
        claude_after = json.loads((self.home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(claude_after["hooks"]["PreToolUse"], [{"matcher": "Bash", "hooks": []}])

        codex_res = install_host_hook("codex", ROOT, home_dir=self.home)
        self.assertTrue(any("hooks = false" in note for note in codex_res["notes"]))
        codex_cfg = json.loads((self.home / ".codex" / "hooks.json").read_text(encoding="utf-8"))
        self.assertEqual(codex_cfg["hooks"]["Stop"][0]["matcher"], "")
        self.assertNotIn("PreToolUse", codex_cfg["hooks"])
        codex_cmd = codex_cfg["hooks"]["Stop"][0]["hooks"][0]["command"]
        codex_toml = (self.home / ".codex" / "config.toml").read_text(encoding="utf-8")
        self.assertIn(codex_command_hook_hash("stop", codex_cmd, timeout=10), codex_toml)

        # Qoder 双目录均存在时两处同步写入
        for qdir in (".qoder-cn", ".qoder"):
            qcfg = json.loads((self.home / qdir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(len(qcfg["hooks"]["Stop"]), 1)

        zcfg = json.loads((self.home / ".zcode" / "cli" / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(zcfg["theme"], "dark")
        self.assertIs(zcfg["hooks"]["enabled"], True)
        self.assertEqual(len(zcfg["hooks"]["events"]["Stop"]), 1)

        self.assertTrue(dsh_plugin_script_path(self.home).is_file())
        dsh_patch = (self.home / ".dsh" / "cordis.patch.yml").read_text(encoding="utf-8")
        self.assertIn(DSH_PLUGIN_ENTRY_ID, dsh_patch)
        self.assertIn(DSH_PLUGIN_REL_NAME, dsh_patch)
        self.assertNotIn("\n[]\n", dsh_patch)

    def test_dsh_appends_to_existing_yaml_and_json_flow_entries_without_overwriting(self) -> None:
        (self.home / ".dsh").mkdir(parents=True)
        (self.home / ".dsh" / "cordis.patch.yml").write_text(
            "- id: locale\n  name: '@deepseek-ai/dsh-client-locale'\n",
            encoding="utf-8",
        )
        install_host_hook("deepseek-harness", ROOT, home_dir=self.home)
        text = (self.home / ".dsh" / "cordis.patch.yml").read_text(encoding="utf-8")
        self.assertIn("- id: locale", text)
        self.assertIn(f"- id: {DSH_PLUGIN_ENTRY_ID}", text)

        flow_home = self.home / "flow_home"
        (flow_home / ".dsh").mkdir(parents=True)
        flow_patch = flow_home / ".dsh" / "cordis.patch.yml"
        flow_patch.write_text(
            '# user patch\n[{"insert":[{"id":"agent-fast-dsh","name":"./agent-fast/dsh-plugin.mjs","config":{"profile":"default"}}]}]\n',
            encoding="utf-8",
        )
        install_host_hook("deepseek-harness", ROOT, home_dir=flow_home)
        lines = [ln for ln in flow_patch.read_text(encoding="utf-8").splitlines() if not ln.strip().startswith("#")]
        parsed = json.loads("\n".join(lines))
        self.assertEqual(len(parsed), 2)
        self.assertEqual(parsed[0]["insert"][0]["id"], "agent-fast-dsh")
        self.assertEqual(parsed[1]["insert"][0]["id"], DSH_PLUGIN_ENTRY_ID)
        self.assertEqual(parsed[1]["insert"][0]["name"], DSH_PLUGIN_REL_NAME)

    def test_corrupted_host_json_raises_without_overwriting(self) -> None:
        cfg = self.home / ".claude" / "settings.json"
        cfg.parent.mkdir(parents=True)
        cfg.write_text("{broken json", encoding="utf-8")
        with self.assertRaises(HostHookError) as ctx:
            install_host_hook("claude-code", ROOT, home_dir=self.home)
        self.assertEqual(ctx.exception.code, "host_hook_invalid_config")
        self.assertEqual(cfg.read_text(encoding="utf-8"), "{broken json")

    def test_interactive_selection_retries_invalid_and_installs_chosen_host(self) -> None:
        (self.home / ".claude").mkdir(parents=True)
        answers = iter(["99", "2"])
        outputs: list[str] = []
        result = reconcile_host_hook(
            action="init",
            target=self.home / "proj",
            source_root=ROOT,
            apply=True,
            selected_host=None,
            as_json=False,
            interactive=True,
            home_dir=self.home,
            environ={},
            input_fn=lambda _: next(answers),
            output_fn=outputs.append,
        )
        self.assertEqual(result["status"], "configured")
        self.assertEqual(result["host"], "claude-code")
        self.assertTrue(is_host_configured("claude-code", self.home))
        self.assertTrue(any("无效选择" in line for line in outputs))

    def test_interactive_eof_returns_skipped(self) -> None:
        def _eof(_: str) -> str:
            raise EOFError()

        result = reconcile_host_hook(
            action="init",
            target=self.home / "proj",
            source_root=ROOT,
            apply=True,
            selected_host=None,
            as_json=False,
            interactive=True,
            home_dir=self.home,
            environ={},
            input_fn=_eof,
            output_fn=lambda _: None,
        )
        self.assertEqual(result["status"], "skipped")
        self.assertFalse(canonical_hook_script_path(self.home).exists())

    def test_active_env_not_configured_still_marks_missing(self) -> None:
        install_host_hook("antigravity", ROOT, home_dir=self.home)
        info_plain = inspect_host_hooks(home_dir=self.home, environ={})
        self.assertEqual(info_plain["status"], "already_configured")
        info_claude = inspect_host_hooks(home_dir=self.home, environ={"CLAUDECODE": "1"})
        self.assertEqual(info_claude["status"], "missing")
        self.assertEqual(info_claude["active_host_hint"], "claude-code")

    def test_workflow_without_accelerator_preserves_user_changes(self) -> None:
        rule = antigravity_rules_dir(self.home) / "docs-harness-workflow.md"
        install_host_hook("antigravity", ROOT, home_dir=self.home, environ={})
        text = rule.read_text(encoding="utf-8")
        self.assertIn("≤300", text)
        self.assertIn("原生", text)
        self.assertIn("产品一致性规则", text)
        self.assertIn("禁以双边互 Mock 宣称闭环", text)
        self.assertNotIn("agy-fast", text)
        edited = text + "# custom\n"
        rule.write_text(edited, encoding="utf-8")
        result = install_host_hook("antigravity", ROOT, home_dir=self.home, environ={})
        self.assertIn(str(rule), " ".join(result["notes"]))
        self.assertEqual(rule.read_text(encoding="utf-8"), edited)

    def test_known_historical_managed_rule_auto_upgrades_without_clobbering_custom(self) -> None:
        rules_dir = antigravity_rules_dir(self.home)
        rules_dir.mkdir(parents=True)
        wf_rule = rules_dir / "docs-harness-workflow.md"
        # 模拟 2.46.5 旧版受管规则（带 CRLF 换行）
        legacy_workflow = (
            "---\r\ntrigger: always_on\r\n---\r\n\r\n"
            "<!-- docs-harness:managed-host-rule:workflow -->\r\n"
            "# Docs Harness 工作流\r\n\r\n"
            "- 只用当前会话实际提供且获准的工具。已有加速器路由时沿用其工具选择，不重复执行。\r\n"
            "  无对应工具时使用原生搜索、读取、编辑和命令，无须安装插件。\r\n"
            "- 沿用项目或工具已有的调查步骤，不重复跑。无指引时，简单故障直接验证，复杂故障复用索引和已读证据，\r\n"
            "  从真实入口核实分支、边界和消费者，区分可达调用和候选定义。跟踪同一输入的不变量，找首次偏差，\r\n"
            "  用成本最低且预期不同的观察区分竞争解释。证据充分即停。\r\n"
            "- 区分实证、推测、待测与候选改进。无法解释全部现象就保留缺口，给最小判别实验，不虚报指标。\r\n"
            "  优先复用已存在的能力，未证明必要不加层或额外模型调用。只修共因，验证原例和同类。\r\n"
            "- 排查跨模块、跨端桥接、状态机或队列链路缺陷并给出方案时，顺着“入口判定 → 上下文/历史拼装 → 队列与并发锁 → 状态复位”"
            "顺带检查整条链路是否存在其他独立隐藏缺陷（重点关注上下文漏传、并发抢锁、状态残留与分支优先级冲突）；"
            "查实后按严重度分级汇报，交由用户决定是否顺手一并修复，不擅自扩大修改范围。\r\n"
            "- 先列出接口、实现与测试依赖，独立读取可并行。没有阅读路由时，已知范围直接读，\r\n"
            "  预算内的短文件（≤300 行）一次读完，陌生长文件先用可用的 quick_outline 或原生符号搜索定位再分段读。\r\n"
            "- 大范围搜索先列文件或计数，再限定路径和结果量取正文。批量检查只合并独立任务，\r\n"
            "  默认保留简明结果，共用 SDK 或构建锁的命令串行执行。\r\n"
            "- 编辑成功后再启动依赖该改动的验证，或使用有顺序保证的内联验证。相同用例连续失败两次先追踪完整调用链。\r\n"
            "- 跨模块、高风险或需确认后开工的正式落地方案，必须先落盘方案文件（如 `docs/plans/<任务>.md` 或带反馈标记的方案文档）"
            "再交付确认，由确定性治本门禁把关，不在聊天正文裸写长方案。\r\n"
            "- 阶段切换时按上下文余量决定是否压缩，复用已有审查证据。按宿主收尾规则汇总改动，避免重复检查。\r\n"
        )
        wf_rule.write_bytes(legacy_workflow.encode("utf-8"))
        upgraded = install_host_hook("antigravity", ROOT, home_dir=self.home, environ={})
        self.assertIn(str(wf_rule), upgraded["changed"])
        new_text = wf_rule.read_text(encoding="utf-8")
        self.assertIn("产品一致性规则", new_text)
        self.assertIn("禁以双边互 Mock 宣称闭环", new_text)
        # 再次执行必须完全幂等
        again = install_host_hook("antigravity", ROOT, home_dir=self.home, environ={})
        self.assertEqual(again["changed"], [])

    def test_antigravity_rules_platform_filter_preserves_user_rules_and_idempotent(self) -> None:
        rules_dir = antigravity_rules_dir(self.home)
        rules_dir.mkdir(parents=True)
        custom = rules_dir / "my-custom-rule.md"
        custom.write_text("# user rule\n", encoding="utf-8")
        retired = rules_dir / "docs-harness-plain-language.md"
        retired.write_text("<!-- docs-harness:managed-host-rule:plain-language -->\nold\n", encoding="utf-8")
        win_res = install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        sub_rule, out_rule, gui_rule = (rules_dir / n for n in ("docs-harness-antigravity-subagents.md", "docs-harness-output-rules.md", "docs-harness-windows-gui-launch.md"))
        self.assertEqual(win_res["rule_paths"], [str(sub_rule), str(out_rule), str(rules_dir / "docs-harness-workflow.md"), str(gui_rule)])
        sub_text = sub_rule.read_text(encoding="utf-8")
        self.assertTrue(sub_text.startswith("---\ntrigger: always_on\n---") and all(k in sub_text for k in ('Model="flash"', "runtime inspect", "send_message", "原型呈交前与完工后双门禁", "画芯与排版解耦", "全任务两步收尾提速铁律", "report closeout", "并行子智能体防冷启动与防撞锁铁律", "任务书自带公共接口摘要", "共享全局锁")))
        out_text = out_rule.read_text(encoding="utf-8")
        self.assertTrue(all(k in out_text for k in ("保留少量关键文件名", "Antigravity 右侧 Artifact 全幅面板", "原型交付前必过无头截图 + 视觉总监预审", "先对齐真 UI、局部精修、大原型隔离主上下文", "局部补丁修改", "整文件覆写")))
        self.assertIn("netstat -ano", gui_rule.read_text(encoding="utf-8"))
        self.assertFalse(retired.exists())
        self.assertEqual(custom.read_text(encoding="utf-8"), "# user rule\n")
        self.assertEqual(install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)["changed"], [])
        # 非 Windows 只写全平台规则（配额与统一输出规范），不写 Windows 桌面启动规则；其他宿主不碰 rules 目录
        posix_home = Path(self._tmp.name) / "posix_home"
        posix_rules = antigravity_rules_dir(posix_home)
        posix_rules.mkdir(parents=True)
        (posix_rules / "docs-harness-plain-language.md").write_text("# user custom without marker\n", encoding="utf-8")
        posix_res = install_host_hook("antigravity", ROOT, home_dir=posix_home, is_windows=False)
        posix_expected = [str(posix_rules / n) for n in ("docs-harness-antigravity-subagents.md", "docs-harness-output-rules.md", "docs-harness-workflow.md")]
        self.assertEqual(posix_res["rule_paths"], posix_expected)
        self.assertTrue(all(Path(p).is_file() for p in posix_expected) and (posix_rules / "docs-harness-plain-language.md").is_file())
        self.assertFalse((posix_rules / "docs-harness-windows-gui-launch.md").exists())
        claude_home = Path(self._tmp.name) / "claude_home"
        self.assertEqual(install_host_hook("claude-code", ROOT, home_dir=claude_home, is_windows=True)["rule_paths"], [])
        self.assertFalse(antigravity_rules_dir(claude_home).exists())

    def test_antigravity_refresh_requires_explicit_host(self) -> None:
        preview = inspect_host_hooks(home_dir=self.home, environ={}, selected_host="antigravity", is_windows=True)
        for name in ("docs-harness-antigravity-subagents.md", "docs-harness-output-rules.md", "docs-harness-windows-gui-launch.md"):
            self.assertTrue(any(p.endswith(name) for p in preview["planned_files"]))
        self.assertFalse(antigravity_rules_dir(self.home).exists())

        # 模拟老版本已配 hooks.json 但尚无受管规则：显式指定后才补齐
        install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        sub_rule = antigravity_rules_dir(self.home) / "docs-harness-antigravity-subagents.md"
        sub_rule.unlink()
        refreshed = reconcile_host_hook(
            action="upgrade", target=self.home / "proj", source_root=ROOT, apply=True,
            selected_host=None, as_json=True, interactive=False,
            home_dir=self.home, environ={}, is_windows=True,
        )
        self.assertEqual(refreshed["status"], "already_configured")
        self.assertFalse(sub_rule.exists())
        explicit = install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        self.assertIn(str(sub_rule), explicit["changed"])
        self.assertTrue(sub_rule.is_file())
        again = reconcile_host_hook(
            action="upgrade", target=self.home / "proj", source_root=ROOT, apply=True,
            selected_host=None, as_json=True, interactive=False,
            home_dir=self.home, environ={}, is_windows=True,
        )
        self.assertEqual(again["rules_updated"], [])


class UnifiedStopHookRuntimeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.guard = self.tmp_dir / "guard.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_jsonl(self, name: str, entries: list[dict]) -> str:
        path = self.tmp_dir / name
        with path.open("w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        return str(path)

    def test_antigravity_dialect_triggers_once_and_respects_continuation_active(self) -> None:
        plan_file = self.tmp_dir / "docs" / "plans" / "ble-timeout.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# BLE Timeout Plan\n", encoding="utf-8")
        tpath = self._write_jsonl("agy.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n配对页重扫卡住 15 秒，给个方案\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "read_file", "args": {"Path": '"lib/ble/pairing_controller.dart"'}},
                {"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}},
            ]},
            {"type": "PLANNER_RESPONSE", "content": "方案已写入 docs/plans/ble-timeout.md。"},
        ])
        attest = self.tmp_dir / "attest_agy.json"
        first = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "transcriptPath": tpath,
                "lastUserInput": "配对页重扫卡住 15 秒，给个方案",
            },
            guard_cache_path=self.guard,
            attestation_path=attest,
        )
        self.assertEqual(first, {"decision": "continue", "reason": ANTIGRAVITY_CHALLENGE_REASON})
        self.assertIn("Worked for", first["reason"])
        self.assertIn("自包含", first["reason"])
        self.assertNotIn("用 1–2 句给出依据直接确认", first["reason"])
        second = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": True,
                "transcriptPath": tpath,
                "lastUserInput": "配对页重扫卡住 15 秒，给个方案",
            },
            guard_cache_path=self.tmp_dir / "guard_cont.json",
            attestation_path=attest,
        )
        self.assertEqual(second, {})

    def test_antigravity_blocks_repeat_when_transcript_has_stop_system_message(self) -> None:
        followup = (
            "确认已最小治本：唯一真源调整与单一门禁已核验无遗漏入口，无需追加额外补丁，"
            "等待你确认后直接开始执行全部改动并补充对应回归测试。" * 2
        )
        for label, injected_reason in (
            ("antigravity", ANTIGRAVITY_CHALLENGE_REASON),
            ("legacy", CHALLENGE_REASON),
        ):
            tpath = self._write_jsonl(f"agy_challenged_{label}.jsonl", [
                {"type": "USER_INPUT", "content": "<USER_REQUEST>\n检查下原因并给方案\n</USER_REQUEST>"},
                {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "read_file", "args": {"Path": '"scripts/a.py"'}}]},
                {"type": "PLANNER_RESPONSE", "content": "修复方案：直接调整状态所有者层。" + ("说明。" * 60)},
                {"type": "SYSTEM_MESSAGE", "content": f"<SYSTEM_MESSAGE>\nStop hook blocked termination: {injected_reason}\n</SYSTEM_MESSAGE>"},
                {"type": "PLANNER_RESPONSE", "content": followup},
            ])
            for extra in ({"continuationActive": False}, {}):
                res = evaluate_stop(
                    {
                        "hookEventName": "Stop",
                        "terminationReason": "NO_TOOL_CALL",
                        "fullyIdle": True,
                        "transcriptPath": tpath,
                        "lastUserInput": "检查下原因并给方案",
                        **extra,
                    },
                    guard_cache_path=self.tmp_dir / f"guard_{label}_{len(extra)}.json",
                )
                self.assertEqual(res, {}, msg=f"Should skip when challenged in transcript ({label}): {extra}")

    def test_antigravity_loop_guard_blocks_second_trigger_and_allows_new_user_turn(self) -> None:
        prompt = "排查一下为什么这里报错，怎么修比较好"
        plan_file = self.tmp_dir / "docs" / "plans" / "err-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Error Fix Plan\n", encoding="utf-8")
        entries = [
            {"type": "USER_INPUT", "content": f"<USER_REQUEST>\n{prompt}\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}}]},
            {"type": "PLANNER_RESPONSE", "content": "已写入方案文件。"},
        ]
        tpath = self._write_jsonl("agy_guard.jsonl", entries)
        attest = self.tmp_dir / "attest_guard.json"
        payload = {
            "hookEventName": "Stop",
            "terminationReason": "NO_TOOL_CALL",
            "fullyIdle": True,
            "continuationActive": False,
            "conversationId": "conv-agy-1",
            "transcriptPath": tpath,
            "lastUserInput": prompt,
        }
        first = evaluate_stop(payload, guard_cache_path=self.guard, attestation_path=attest)
        self.assertEqual(first, {"decision": "continue", "reason": ANTIGRAVITY_CHALLENGE_REASON})
        second = evaluate_stop(payload, guard_cache_path=self.guard, attestation_path=attest)
        self.assertEqual(second, {})

        # 同一会话内用户以完全相同的文本发起下一轮提问，因 last_user_idx 递增应重新允许触发 1 次
        entries.extend([
            {"type": "USER_INPUT", "content": f"<USER_REQUEST>\n{prompt}\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}}]},
            {"type": "PLANNER_RESPONSE", "content": "已更新方案文件。"},
        ])
        tpath = self._write_jsonl("agy_guard.jsonl", entries)
        third = evaluate_stop(payload, guard_cache_path=self.guard, attestation_path=attest)
        self.assertEqual(third, {"decision": "continue", "reason": ANTIGRAVITY_CHALLENGE_REASON})

    def test_claude_dialect_ignores_injected_challenge_user_message_and_blocks_repeat(self) -> None:
        followup = (
            "确认已最小治本：已经读取全部相关源码并确认唯一根因与状态所有者，无需多余补丁。" * 2
        )
        tpath = self._write_jsonl("claude_challenged.jsonl", [
            {"type": "user", "message": {"role": "user", "content": "给我一个修复方案，先别改代码"}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "name": "Read", "input": {"file_path": "src/service.py"}},
            ]}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "text", "text": "修复方案：" + ("步骤。" * 60)},
            ]}},
            {"type": "user", "message": {"role": "user", "content": CHALLENGE_REASON}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "text", "text": followup},
            ]}},
        ])
        res = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "sess-challenged",
                "stop_hook_active": False,
                "transcript_path": tpath,
                "last_assistant_message": followup,
            },
            guard_cache_path=self.tmp_dir / "guard_claude_clean.json",
        )
        self.assertEqual(res, {})

    def test_claude_dialect_handles_tool_result_user_blocks_and_fallback_loop_guard(self) -> None:
        plan_file = self.tmp_dir / "docs" / "plans" / "claude-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Claude Fix Plan\n", encoding="utf-8")
        reply = "方案已写入 docs/plans/claude-fix.md，请确认。"
        tpath = self._write_jsonl("claude.jsonl", [
            {"type": "user", "message": {"role": "user", "content": "给我一个修复方案，先别改代码"}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "name": "Write", "input": {"file_path": str(plan_file)}},
            ]}},
            # Claude JSONL 中 tool_result 也以 role=user 出现，不能覆盖人类提问
            {"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
            ]}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "text", "text": reply},
            ]}},
        ])
        attest = self.tmp_dir / "attest_claude.json"
        payload = {
            "hook_event_name": "Stop",
            "session_id": "sess-1",
            "stop_hook_active": False,
            "transcript_path": tpath,
            "last_assistant_message": reply,
        }
        first = evaluate_stop(payload, guard_cache_path=self.guard, attestation_path=attest)
        self.assertEqual(first, {"decision": "block", "reason": CHALLENGE_REASON})
        # 模拟桥接插件漏传 stop_hook_active=true：进程外防重兜底仍阻断第二次触发
        second = evaluate_stop(payload, guard_cache_path=self.guard, attestation_path=attest)
        self.assertEqual(second, {})

    def test_codex_inline_summary_triggers_on_plan_and_skips_when_edited(self) -> None:
        attest = self.tmp_dir / "attest_codex.json"
        res = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-1",
                "turn_id": "turn-1",
                "stop_hook_active": False,
                "last_assistant_message": "方案已创建。",
                "turn_summary": {"created_plan": True, "edited_code": False},
            },
            guard_cache_path=self.guard,
            attestation_path=attest,
        )
        self.assertEqual(res.get("decision"), "block")

        res2 = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-1",
                "turn_id": "turn-2",
                "stop_hook_active": False,
                "last_assistant_message": "已完成修改并通过全部单测。",
                "turn_summary": {"created_plan": True, "edited_code": True},
            },
            guard_cache_path=self.guard,
            attestation_path=attest,
        )
        self.assertEqual(res2, {})

    def test_installed_script_runs_as_subprocess_for_both_dialects(self) -> None:
        home = self.tmp_dir / "home"
        install_host_hook("antigravity", ROOT, home_dir=home)
        script = canonical_hook_script_path(home)
        plan_file = self.tmp_dir / "docs" / "plans" / "sub-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Sub Fix Plan\n", encoding="utf-8")
        tpath = self._write_jsonl("sub.jsonl", [
            {"type": "USER_INPUT", "content": "帮我出个修复方案"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}}]},
            {"type": "PLANNER_RESPONSE", "content": "方案已写入 docs/plans/sub-fix.md。"},
        ])
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps({
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "transcriptPath": tpath,
                "lastUserInput": "帮我出个修复方案",
            }, ensure_ascii=False),
            env={**os.environ, "DOCS_HARNESS_PLAN_ATTESTATION_FILE": str(self.tmp_dir / "sub_attest.json"), "DOCS_HARNESS_HOOK_LOG": "off", "TMPDIR": str(self.tmp_dir)},
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=True,
        )
        parsed_stdout = json.loads(proc.stdout)
        self.assertEqual(parsed_stdout["decision"], "continue")
        self.assertEqual(parsed_stdout["reason"], ANTIGRAVITY_CHALLENGE_REASON)

        # 验证写入 hooks.json 的真实 command 字符串可被宿主 shell 直接拉起（含 Windows cmd /c）
        cfg = json.loads((home / ".gemini" / "config" / "hooks.json").read_text(encoding="utf-8"))
        cmd = cfg["plan-root-cause-challenge"]["Stop"][0]["command"]
        shell_argv = ["cmd", "/c", cmd] if os.name == "nt" else ["sh", "-c", cmd]
        shell_proc = subprocess.run(
            shell_argv,
            cwd=str(home / ".gemini" / "config"),
            input=json.dumps({
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": True,
            }),
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=True,
        )
        self.assertEqual(json.loads(shell_proc.stdout), {})

    def test_request_feedback_skips_visual_mockups_but_keeps_architecture_and_plan_paths(self) -> None:
        def _run_artifact(tag: str, path_val: str, summary: str, prompt: str, reply: str) -> dict:
            meta = json.dumps({"RequestFeedback": True, "Summary": summary, "UserFacing": True}, ensure_ascii=False)
            tpath = self._write_jsonl(f"agy_{tag}.jsonl", [
                {"type": "USER_INPUT", "content": f"<USER_REQUEST>\n{prompt}\n</USER_REQUEST>"},
                {"type": "PLANNER_RESPONSE", "tool_calls": [
                    {"name": "read_file", "args": {"Path": '"app/lib/ui/page.dart"'}},
                    {"name": "write_file", "args": {"Path": json.dumps(path_val), "ArtifactMetadata": meta}},
                ]},
                {"type": "PLANNER_RESPONSE", "content": reply},
            ])
            return evaluate_stop(
                {
                    "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL",
                    "fullyIdle": True, "continuationActive": False,
                    "conversationId": f"conv-{tag}", "transcriptPath": tpath, "lastUserInput": prompt,
                },
                guard_cache_path=self.tmp_dir / f"guard_{tag}.json",
            )

        # 1. 视觉模拟图 / 视觉预览 / walkthrough 带 RequestFeedback=true 不应误判为代码方案
        non_plans = (
            ("mockup", r"C:\u\brain\c1\membership_ui_mockup.md", "录音卡 v2 视觉重设计模拟图", "先用生图功能生成一个模拟图"),
            ("preview", r"C:\u\brain\c2\extension_visual_preview.md", "插件统一视觉改版预览集", "把新版界面预览图整理一下"),
            ("walkthrough", r"C:\u\brain\c3\walkthrough.md", "改动走查说明", "整理一下走查结果"),
        )
        for tag, path_val, summary, prompt in non_plans:
            self.assertEqual(_run_artifact(tag, path_val, summary, prompt, "已整理视觉模拟图请查看。" * 8), {}, tag)

        # 2. 正式架构设计 / 方案文档创建且尚未改码，应触发单次治本反证，并在同轮防重后放行
        for tag, path_val, summary, prompt in (
            ("arch", r"C:\u\brain\c4\bidirectional-architecture.md", "全矩阵双向对接开放平台架构设计", "梳理一下对接架构"),
            ("proto_plan", "docs/plans/frontend-prototype-review.md", "前端交互原型与视觉审查方案", "冻结原型与视觉审查方案"),
        ):
            first = _run_artifact(tag, path_val, summary, prompt, "已完成方案文档，请审阅。")
            self.assertEqual(first.get("decision"), "continue", tag)
            self.assertIn("[Docs Harness 补查]", first.get("reason", ""), tag)
            self.assertIn("① 修复缺陷时：查清根因与状态归属", first.get("reason", ""), tag)
            self.assertEqual(_run_artifact(tag, path_val, summary, prompt, "已完成方案文档，请审阅。"), {}, tag)


class ProjectInitUpgradeHostHookCliTest(HarnessTestBase):
    def setUp(self) -> None:
        super().setUp()
        self._home_tmp = tempfile.TemporaryDirectory()
        self.fake_home = Path(self._home_tmp.name)

    def tearDown(self) -> None:
        self._home_tmp.cleanup()
        super().tearDown()

    def _run_with_home(self, *args: str, env_extra: dict[str, str] | None = None, expect_code: int = 0) -> dict:
        env = {**os.environ, HOME_OVERRIDE_ENV: str(self.fake_home), "DOCS_HARNESS_SKIP_HOST_PLUGINS": "1"}
        for key in list(env.keys()):
            if any(key.startswith(p) or key == p for p in (
                "ANTIGRAVITY_", "AGY_", "CLAUDECODE", "CLAUDE_CODE_",
                "CODEX_", "QODER_", "QODERCN_", "ZCODE_", "DSH_",
            )):
                env.pop(key, None)
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(HARNESS), *args, "--json"],
            cwd=str(ROOT),
            env=env,
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, expect_code, proc.stdout + proc.stderr)
        return json.loads(proc.stdout)

    def test_preview_apply_needs_selection_then_configure_and_reuse(self) -> None:
        (self.fake_home / ".gemini" / "config").mkdir(parents=True)
        preview = self._run_with_home("project", "init", "--target", str(self.project))
        self.assertEqual(preview["host_hook"]["status"], "missing")
        self.assertFalse(canonical_hook_script_path(self.fake_home).exists())

        applied = self._run_with_home("project", "init", "--target", str(self.project), "--apply")
        self.assertNotIn("notices", applied)
        self.assertEqual(applied["host_hook"]["status"], "needs_host_selection")
        self.assertEqual(applied["host_hook"]["available_hosts"], [*HOST_IDS, "skip"])
        self.assertIn("--host", applied["host_hook"]["next_action"])

        configured = self._run_with_home(
            "project", "upgrade", "--target", str(self.project), "--apply", "--host", "antigravity"
        )
        self.assertEqual(configured["host_hook"]["status"], "configured")
        self.assertEqual(configured["host_hook"]["host"], "antigravity")
        self.assertTrue(is_host_configured("antigravity", self.fake_home))
        rules_dir = antigravity_rules_dir(self.fake_home)
        self.assertTrue((rules_dir / "docs-harness-antigravity-subagents.md").is_file())
        self.assertTrue((rules_dir / "docs-harness-output-rules.md").is_file())
        self.assertEqual((rules_dir / "docs-harness-windows-gui-launch.md").is_file(), os.name == "nt")

        # 项目升级、跳过和新项目初始化均不能刷新已配置用户脚本。
        user_script = canonical_hook_script_path(self.fake_home)
        user_script.write_text("# local override")
        for extra in ([], ["--host", "skip"]):
            self._run_with_home("project", "upgrade", "--target", str(self.project), "--apply", *extra)
            self.assertEqual(user_script.read_text(), "# local override")
        second_project = Path(self.temp.name) / "project2"
        second_project.mkdir()
        second = self._run_with_home("project", "init", "--target", str(second_project), "--apply")
        self.assertEqual(second["host_hook"]["status"], "already_configured")
        self.assertEqual(user_script.read_text(), "# local override")
        self.assertTrue("antigravity" in second["host_hook"]["configured_hosts"] and second["host_hook"]["rules_updated"] == [])

    def test_host_flag_rejected_on_non_install_actions(self) -> None:
        self._run_with_home("project", "init", "--target", str(self.project), "--apply", "--host", "skip")
        err = self._run_with_home("project", "check", "--target", str(self.project), "--host", "antigravity", expect_code=2)
        self.assertEqual(err["code"], "unsupported_flag")


if __name__ == "__main__":
    unittest.main()
