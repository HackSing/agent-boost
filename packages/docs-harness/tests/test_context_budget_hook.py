"""Antigravity 上下文水位 PreInvocation 钩子、循环熔断回放与宿主规则/配置升级回归测试。"""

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

from context_budget_hook import (  # noqa: E402
    CONTEXT_HIGH_TOKENS,
    CONTEXT_RESET_TOKENS,
    CONTEXT_WARN_TOKENS,
    LOOP_COOLDOWN_INVOCATIONS,
    LOOP_DIAG_LOG_ENV,
    LOOP_FAIL_STREAK_THRESHOLD,
    LOOP_MIN_INVOCATIONS,
    LOOP_NO_EDIT_INVOCATIONS,
    LOOP_NO_EDIT_TOOL_CALLS,
    LOOP_OVERLAP_READ_THRESHOLD,
    LOOP_SAME_FILE_READ_THRESHOLD,
    evaluate_pre_invocation,
    inspect_current_turn_loop,
    read_latest_context_tokens,
)
from harness_test_base import ROOT  # noqa: E402
from host_hooks import (  # noqa: E402
    CONTEXT_HOOK_ENTRY_ID,
    canonical_context_hook_script_path,
    inspect_host_hooks,
    install_host_hook,
    reconcile_host_hook,
)
from host_rules import antigravity_rules_dir  # noqa: E402


class ContextBudgetHookRuntimeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.state_path = self.tmp_dir / "state.json"
        self.diag_path = self.tmp_dir / "context-hook.jsonl"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_transcript(self, name: str, entries: list[dict]) -> Path:
        path = self.tmp_dir / name
        with path.open("w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        return path

    def _payload(
        self, transcript: Path, *, invocation_num: int = 0, user_input: str = "继续",
        conv_id: str = "conv-demo-01", root_id: str | None = None,
    ) -> dict:
        data = {
            "hookEventName": "PreInvocation",
            "conversationId": conv_id,
            "transcriptPath": str(transcript),
            "artifactDirectoryPath": str(self.tmp_dir / "artifacts"),
            "invocationNum": invocation_num,
            "lastUserInput": user_input,
        }
        if root_id is not None:
            data["rootConversationId"] = root_id
        return data

    def test_thresholds_debounce_and_reset_after_compaction(self) -> None:
        t_low = self._write_transcript("t_low.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 12_000, "cache_read_tokens": 140_000},
        ])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_low), state_path=self.state_path), {})

        t_200 = self._write_transcript("t_200.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 15_000, "cache_read_tokens": CONTEXT_WARN_TOKENS},
        ])
        res_200 = evaluate_pre_invocation(self._payload(t_200), state_path=self.state_path)
        self.assertEqual(list(res_200.keys()), ["injectSteps"])
        msg = res_200["injectSteps"][0]["systemMessage"]
        self.assertEqual(msg["systemMessage"], "")
        self.assertIn("/compact", msg["metadata"]["user_markdown"])
        self.assertIn("215k", msg["metadata"]["user_markdown"])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_200), state_path=self.state_path), {})

        t_350 = self._write_transcript("t_350.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 20_000, "cache_read_tokens": CONTEXT_HIGH_TOKENS},
        ])
        res_350 = evaluate_pre_invocation(self._payload(t_350), state_path=self.state_path)
        self.assertIn("370k", res_350["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_350), state_path=self.state_path), {})

        t_ckpt = self._write_transcript("t_ckpt.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 20_000, "cache_read_tokens": 360_000},
            {"type": "CHECKPOINT", "content": "# Resuming from a compaction"},
        ])
        self.assertEqual(read_latest_context_tokens(t_ckpt), 0)
        self.assertEqual(evaluate_pre_invocation(self._payload(t_ckpt), state_path=self.state_path), {})
        t_again = self._write_transcript("t_again.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 5_000, "cache_read_tokens": CONTEXT_WARN_TOKENS},
        ])
        self.assertIn("injectSteps", evaluate_pre_invocation(self._payload(t_again), state_path=self.state_path))

        t_reset = self._write_transcript("t_reset.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": CONTEXT_RESET_TOKENS - 20_000},
        ])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_reset), state_path=self.state_path), {})
        self.assertIn("injectSteps", evaluate_pre_invocation(self._payload(t_again), state_path=self.state_path))

    def test_skips_followup_invocations_subagents_and_large_tail_works_under_python_S(self) -> None:
        sub = self._write_transcript("sub.jsonl", [
            {"type": "SYSTEM_MESSAGE", "source": "SYSTEM_SDK", "content": "subagent start"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": 380_000},
        ])
        self.assertIsNone(read_latest_context_tokens(sub))
        self.assertEqual(evaluate_pre_invocation(self._payload(sub), state_path=self.state_path), {})

        # 主会话日志但载荷标注为子智能体（rootConversationId != conversationId）也必须跳过
        main_log = self._write_transcript("main_for_sub.jsonl", [
            {"type": "USER_INPUT", "content": "start"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": 380_000},
        ])
        self.assertEqual(
            evaluate_pre_invocation(
                self._payload(main_log, conv_id="sub-1", root_id="root-1"), state_path=self.state_path,
            ),
            {},
        )

        big = self.tmp_dir / "big.jsonl"
        with big.open("w", encoding="utf-8") as handle:
            handle.write(json.dumps({"type": "USER_INPUT", "content": "start"}) + "\n")
            filler = "x" * 20_000
            for idx in range(20):
                handle.write(json.dumps({"type": "GENERIC", "step_index": idx, "content": filler}) + "\n")
            handle.write(json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": 250_000}) + "\n")
        self.assertEqual(read_latest_context_tokens(big), 260_000)
        self.assertEqual(evaluate_pre_invocation(self._payload(big, invocation_num=1), state_path=self.state_path), {})
        self.assertEqual(evaluate_pre_invocation(self._payload(big, user_input=""), state_path=self.state_path), {})

        hook_script = ROOT / "scripts" / "context_budget_hook.py"
        env = {**os.environ, LOOP_DIAG_LOG_ENV: "off"}
        proc = subprocess.run(
            [sys.executable, "-S", "-X", "utf8", str(hook_script)],
            input=json.dumps(self._payload(big)),
            text=True, encoding="utf-8", capture_output=True, check=False, env=env,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertIn("260k", out["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"])

    def test_tool_loop_circuit_breaker_triggers_cools_down_and_ignores_normal_batches(self) -> None:
        short_batch = self._write_transcript("short_batch.jsonl", [
            {"type": "USER_INPUT", "content": "查一下几个文件"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "read_file", "args": {"Path": f'"src/mod_{i}.py"'}} for i in range(15)
            ]},
        ])
        self.assertEqual(evaluate_pre_invocation(self._payload(short_batch, invocation_num=2), state_path=self.state_path), {})

        # 1. 真重叠回读循环触发熔断、冷却静默、上限 2 次、落盘脱敏诊断日志
        repeat_entries = [{"type": "USER_INPUT", "step_index": 0, "content": "排查输入框失灵原因"}]
        for idx in range(LOOP_SAME_FILE_READ_THRESHOLD):
            repeat_entries.append({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{"name": "read_file", "args": {"Path": '"src/desktop/executor.ts"', "StartLine": idx * 20 + 1}}],
            })
        repeat_log = self._write_transcript("repeat_reads.jsonl", repeat_entries)
        stats = inspect_current_turn_loop(repeat_log)
        self.assertIsNotNone(stats)
        self.assertEqual(stats["max_same_file_reads"], LOOP_SAME_FILE_READ_THRESHOLD)
        self.assertGreaterEqual(stats["top_redundant_reads"], LOOP_OVERLAP_READ_THRESHOLD)
        self.assertEqual(stats["top_redundant_name"], "executor.ts")
        self.assertFalse(stats["edited_deliverable"])

        hit1 = evaluate_pre_invocation(
            self._payload(repeat_log, invocation_num=LOOP_MIN_INVOCATIONS),
            state_path=self.state_path, diag_log_path=self.diag_path,
        )
        self.assertIn("injectSteps", hit1)
        sys_msg = hit1["injectSteps"][0]["systemMessage"]
        self.assertIn("循环熔断提醒", sys_msg["systemMessage"])
        self.assertIn("executor.ts", sys_msg["systemMessage"])
        self.assertIn("重叠行段回读", sys_msg["metadata"]["user_markdown"])
        diag_lines = self.diag_path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(diag_lines), 1)
        diag_rec = json.loads(diag_lines[0])
        self.assertEqual(diag_rec["reason"], "redundant_rereads")
        self.assertNotIn("输入框失灵", diag_lines[0])

        self.assertEqual(
            evaluate_pre_invocation(self._payload(repeat_log, invocation_num=LOOP_MIN_INVOCATIONS + 3), state_path=self.state_path),
            {},
        )
        hit2 = evaluate_pre_invocation(
            self._payload(repeat_log, invocation_num=LOOP_MIN_INVOCATIONS + LOOP_COOLDOWN_INVOCATIONS),
            state_path=self.state_path,
        )
        self.assertIn("injectSteps", hit2)
        self.assertEqual(
            evaluate_pre_invocation(
                self._payload(repeat_log, invocation_num=LOOP_MIN_INVOCATIONS + LOOP_COOLDOWN_INVOCATIONS * 2),
                state_path=self.state_path,
            ),
            {},
        )

        # 2. 长时间无交付且近期停滞（仅写 scratch 不算交付，持续绕圈旧文件）触发熔断
        no_edit_entries = [{"type": "USER_INPUT", "step_index": 0, "content": "看下日志为何无法输入"}]
        for idx in range(LOOP_NO_EDIT_INVOCATIONS):
            no_edit_entries.append({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": f'"src/f{idx % 9}.ts"'}},
                    {"name": "mcp_agy-fast_fast_batch_search", "args": {"pattern": f"sym{idx}"}},
                ],
            })
        no_edit_entries.append({
            "type": "PLANNER_RESPONSE",
            "tool_calls": [{"name": "write_file", "args": {"Path": '"/tmp/session/scratch/probe.py"'}}],
        })
        no_edit_log = self._write_transcript("no_edit_loop.jsonl", no_edit_entries)
        res_no_edit = evaluate_pre_invocation(
            self._payload(no_edit_log, invocation_num=LOOP_NO_EDIT_INVOCATIONS),
            state_path=self.tmp_dir / "loop_state.json",
        )
        self.assertIn("injectSteps", res_no_edit)
        self.assertGreaterEqual(inspect_current_turn_loop(no_edit_log)["total_tool_calls"], LOOP_NO_EDIT_TOOL_CALLS)

        # 广域探索（每步仍在读全新文件且无重叠回读）不误拦
        broad_entries = [{"type": "USER_INPUT", "step_index": 0, "content": "做个全仓架构盘点"}]
        for idx in range(LOOP_NO_EDIT_INVOCATIONS):
            broad_entries.append({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": f'"src/module_{idx}.ts"', "StartLine": "1", "EndLine": "120"}},
                    {"name": "mcp_agy-fast_fast_batch_search", "args": {"pattern": f"sym{idx}"}},
                ],
            })
        broad_log = self._write_transcript("broad_survey.jsonl", broad_entries)
        self.assertEqual(
            evaluate_pre_invocation(
                self._payload(broad_log, invocation_num=LOOP_NO_EDIT_INVOCATIONS),
                state_path=self.tmp_dir / "broad_state.json",
            ),
            {},
        )

        # 3. 连续同报错死磕（即使期间有改码）准确触发 repeated_failure_loop
        fail_entries = [{"type": "USER_INPUT", "step_index": 0, "content": "修一下构建失败"}]
        for idx in range(LOOP_FAIL_STREAK_THRESHOLD + 2):
            fail_entries.append({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [
                    {"name": "edit_file", "args": {"Path": '"src/app.ts"'}},
                    {"name": "run_command", "args": {"CommandLine": "npm test"}},
                ],
            })
            fail_entries.append({
                "type": "GENERIC", "exit_code": 1,
                "content": "Created At: 2026-12-21\nCommand exited with code 1.\nError: Cannot find module './missing'",
            })
        fail_log = self._write_transcript("fail_loop.jsonl", fail_entries)
        fail_hit = evaluate_pre_invocation(
            self._payload(fail_log, invocation_num=LOOP_MIN_INVOCATIONS),
            state_path=self.tmp_dir / "fail_state.json",
        )
        self.assertIn("同类命令失败", fail_hit["injectSteps"][0]["systemMessage"]["systemMessage"])

        # 4. 子智能体日志与 python -S -X utf8 端到端验证
        sub_loop = self._write_transcript("sub_loop.jsonl", [{"type": "SYSTEM_MESSAGE", "content": "sub"}, *repeat_entries[1:]])
        self.assertEqual(
            evaluate_pre_invocation(self._payload(sub_loop, invocation_num=LOOP_MIN_INVOCATIONS), state_path=self.tmp_dir / "sub.json"),
            {},
        )
        hook_script = ROOT / "scripts" / "context_budget_hook.py"
        e2e_diag = self.tmp_dir / "e2e-diag.jsonl"
        proc_loop = subprocess.run(
            [sys.executable, "-S", "-X", "utf8", str(hook_script)],
            input=json.dumps(self._payload(no_edit_log, invocation_num=LOOP_NO_EDIT_INVOCATIONS)),
            text=True, encoding="utf-8", capture_output=True, check=False,
            env={**os.environ, LOOP_DIAG_LOG_ENV: str(e2e_diag)},
        )
        self.assertEqual(proc_loop.returncode, 0, proc_loop.stderr)
        self.assertIn("循环熔断提醒", json.loads(proc_loop.stdout)["injectSteps"][0]["systemMessage"]["systemMessage"])
        self.assertTrue(e2e_diag.is_file())

    def test_large_transcript_anchor_stability_and_real_session_false_positive_replays(self) -> None:
        # 1. >1.2 MB 完整日志持续增长时，turn_anchor 必须保持不变，冷却与上限绝不失效
        large_log = self.tmp_dir / "large_sliding.jsonl"
        filler = "z" * 40_000
        with large_log.open("w", encoding="utf-8") as handle:
            handle.write(json.dumps({"type": "USER_INPUT", "step_index": 0, "content": "继续"}) + "\n")
            for idx in range(30):
                handle.write(json.dumps({"type": "GENERIC", "step_index": idx + 1, "content": filler}) + "\n")
            handle.write(json.dumps({"type": "USER_INPUT", "step_index": 40, "content": "继续"}) + "\n")
            # 工具输出里夹带假 USER_INPUT 字样，不能干扰真实边界识别
            handle.write(json.dumps({"type": "GENERIC", "step_index": 41, "content": 'raw log: {"type":"USER_INPUT"}'}) + "\n")
            for idx in range(8):
                handle.write(json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "tool_calls": [{"name": "read_file", "args": {"Path": '"src/hot.ts"', "StartLine": "10", "EndLine": "90"}}],
                }) + "\n")
        self.assertGreater(large_log.stat().st_size, 1_100_000)
        anchor_before = inspect_current_turn_loop(large_log)["turn_anchor"]
        st_large = self.tmp_dir / "large_state.json"
        self.assertIn("injectSteps", evaluate_pre_invocation(self._payload(large_log, invocation_num=14), state_path=st_large))
        # 追加 200 KB 新内容后（模拟日志滑窗推进），锚点不变且冷却期内静默
        with large_log.open("a", encoding="utf-8") as handle:
            for idx in range(5):
                handle.write(json.dumps({"type": "GENERIC", "content": filler}) + "\n")
            handle.write(json.dumps({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{"name": "read_file", "args": {"Path": '"src/hot.ts"', "StartLine": "10", "EndLine": "90"}}],
            }) + "\n")
        self.assertEqual(inspect_current_turn_loop(large_log)["turn_anchor"], anchor_before)
        self.assertEqual(evaluate_pre_invocation(self._payload(large_log, invocation_num=15), state_path=st_large), {})
        # 新一轮再次输入相同短句 "继续"，锚点必须变化（零撞车）
        with large_log.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({"type": "USER_INPUT", "step_index": 90, "content": "继续"}) + "\n")
            for _ in range(6):
                handle.write(json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "tool_calls": [{"name": "read_file", "args": {"Path": '"src/hot.ts"', "StartLine": "10", "EndLine": "90"}}],
                }) + "\n")
        self.assertNotEqual(inspect_current_turn_loop(large_log)["turn_anchor"], anchor_before)
        self.assertIn("injectSteps", evaluate_pre_invocation(self._payload(large_log, invocation_num=12), state_path=st_large))

        # 2. 真实误报回放 A：4000 行大文件 10 次不重叠分段读（含 6 行正常边界重叠）零误报
        chunks_4k = [
            ("210", "260"), ("490", "530"), ("2600", "2635"), ("2730", "2765"), ("3545", "3625"),
            ("3625", "3705"), ("3795", "3898"), ("3895", "3960"), ("3955", "4030"), ("4025", "4050"),
        ]
        log_4k = self._write_transcript("replay_4k_chunks.jsonl", [
            {"type": "USER_INPUT", "step_index": 253, "content": "对齐安全策略"},
            *[
                {"type": "PLANNER_RESPONSE", "tool_calls": [
                    {"name": "read_file", "args": {"Path": '"electron/liveDesktopExecutor.ts"', "StartLine": s, "EndLine": e}},
                ]}
                for s, e in chunks_4k
            ],
        ])
        st_4k = inspect_current_turn_loop(log_4k)
        self.assertEqual(st_4k["top_redundant_reads"], 0)
        self.assertEqual(evaluate_pre_invocation(self._payload(log_4k, invocation_num=15), state_path=self.tmp_dir / "s4k.json"), {})

        # 3. 真实误报回放 B：纯方案修订写入 .docs-harness/plans 必须算合法交付进展，28 步零误报
        plan_entries = [{"type": "USER_INPUT", "step_index": 223, "content": "把桌面端历史同步评估进方案"}]
        for idx in range(25):
            plan_entries.append({
                "type": "PLANNER_RESPONSE",
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": f'"lib/f{idx % 6}.dart"', "StartLine": "1", "EndLine": "120"}},
                    {"name": "mcp_agent-fast_fast_batch_search", "args": {"pattern": f"q{idx}"}},
                ],
            })
        plan_entries.append({
            "type": "PLANNER_RESPONSE",
            "tool_calls": [{"name": "edit_file", "args": {"Path": '"D:/Project/app/.docs-harness/plans/sync-plan.json"'}}],
        })
        log_plan = self._write_transcript("replay_plan_amend.jsonl", plan_entries)
        self.assertTrue(inspect_current_turn_loop(log_plan)["edited_deliverable"])
        self.assertEqual(evaluate_pre_invocation(self._payload(log_plan, invocation_num=28), state_path=self.tmp_dir / "sp.json"), {})

        # 4. 真实误报回放 C：1225 行网关文件分 5 段初读 + 跨文件排查中 5 次小片核对 + 转入批量改码，全程零误报
        gw_entries = [{"type": "USER_INPUT", "step_index": 707, "content": "排查拉取超时并改名为对话"}]
        gw_reads = [
            ("140", "360"), ("480", "700"), ("701", "1150"), ("1", "140"), ("1151", "1225"),
            ("1", "120"), ("560", "625"), ("217", "240"), ("215", "230"), ("945", "962"),
        ]
        for idx, (s, e) in enumerate(gw_reads):
            calls = [{"name": "read_file", "args": {"Path": '"lib/ztai_external_agent_gateway.dart"', "StartLine": s, "EndLine": e}}]
            for extra in range(3):
                calls.append({"name": "read_file", "args": {"Path": f'"lib/other_{idx}_{extra}.dart"', "StartLine": "1", "EndLine": "90"}})
            gw_entries.append({"type": "PLANNER_RESPONSE", "tool_calls": calls})
        log_gw_pre = self._write_transcript("replay_gw_pre.jsonl", gw_entries)
        self.assertEqual(evaluate_pre_invocation(self._payload(log_gw_pre, invocation_num=16), state_path=self.tmp_dir / "sgw.json"), {})
        gw_entries.append({
            "type": "PLANNER_RESPONSE",
            "tool_calls": [
                {"name": "edit_file", "args": {"Path": '"lib/ztai_external_agent_gateway.dart"'}},
                {"name": "edit_file", "args": {"Path": '"lib/app_zh.arb"'}},
            ],
        })
        log_gw_post = self._write_transcript("replay_gw_post.jsonl", gw_entries)
        self.assertEqual(evaluate_pre_invocation(self._payload(log_gw_post, invocation_num=17), state_path=self.tmp_dir / "sgw.json"), {})


class AntigravityContextHookInstallAndRulesTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        patcher = mock.patch.dict(os.environ, {"DOCS_HARNESS_SKIP_HOST_PLUGINS": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._tmp.cleanup)

    def test_install_upgrade_opt_out_and_new_rules(self) -> None:
        preview = inspect_host_hooks(home_dir=self.home, environ={}, selected_host="antigravity", is_windows=True)
        self.assertIn(str(canonical_context_hook_script_path(self.home)), preview["planned_files"])

        first = install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        self.assertEqual(first["status"], "configured")
        self.assertTrue(canonical_context_hook_script_path(self.home).is_file())
        cfg_path = self.home / ".gemini" / "config" / "hooks.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertIn(CONTEXT_HOOK_ENTRY_ID, cfg)
        self.assertIn("PreInvocation", cfg[CONTEXT_HOOK_ENTRY_ID])
        self.assertIn(" -S ", cfg[CONTEXT_HOOK_ENTRY_ID]["PreInvocation"][0]["command"])

        cfg[CONTEXT_HOOK_ENTRY_ID]["enabled"] = False
        cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        second = install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        self.assertEqual(second["changed"], [])
        self.assertIs(json.loads(cfg_path.read_text(encoding="utf-8"))[CONTEXT_HOOK_ENTRY_ID]["enabled"], False)

        home_legacy = Path(self._tmp.name) / "legacy"
        install_host_hook("antigravity", ROOT, home_dir=home_legacy, is_windows=False)
        legacy_cfg = home_legacy / ".gemini" / "config" / "hooks.json"
        data = json.loads(legacy_cfg.read_text(encoding="utf-8"))
        del data[CONTEXT_HOOK_ENTRY_ID]
        legacy_cfg.write_text(json.dumps(data, indent=2), encoding="utf-8")
        canonical_context_hook_script_path(home_legacy).unlink()
        refreshed = reconcile_host_hook(
            action="upgrade", target=home_legacy / "proj", source_root=ROOT, apply=True,
            selected_host=None, as_json=True, interactive=False,
            home_dir=home_legacy, environ={}, is_windows=False,
        )
        self.assertFalse(refreshed["script_updated"])
        self.assertFalse(canonical_context_hook_script_path(home_legacy).exists())
        self.assertEqual(json.loads(legacy_cfg.read_text(encoding="utf-8")), data)
        explicit = reconcile_host_hook(
            action="upgrade", target=home_legacy / "proj", source_root=ROOT, apply=True,
            selected_host="antigravity", as_json=True, interactive=False,
            home_dir=home_legacy, environ={}, is_windows=False,
        )
        self.assertIn(str(canonical_context_hook_script_path(home_legacy)), explicit["changed"])
        self.assertTrue(canonical_context_hook_script_path(home_legacy).is_file())
        self.assertIn(CONTEXT_HOOK_ENTRY_ID, json.loads(legacy_cfg.read_text(encoding="utf-8")))

        rules_dir = antigravity_rules_dir(self.home)
        sub_text = (rules_dir / "docs-harness-antigravity-subagents.md").read_text(encoding="utf-8")
        out_text = (rules_dir / "docs-harness-output-rules.md").read_text(encoding="utf-8")
        self.assertIn("共享测试夹具与模拟服务构造签名", sub_text)
        self.assertIn("旧回归测试对齐涉及超过 2–3 个大测试文件", sub_text)
        self.assertIn("交互原型工程师", out_text)
        self.assertIn("复用该子智能体", out_text)

        claude_home = Path(self._tmp.name) / "claude"
        install_host_hook("claude-code", ROOT, home_dir=claude_home, is_windows=False)
        self.assertFalse(canonical_context_hook_script_path(claude_home).exists())


if __name__ == "__main__":
    unittest.main()
