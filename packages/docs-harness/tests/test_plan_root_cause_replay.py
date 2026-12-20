"""脱敏长回复回归集、跨句证据缺口与轻量可观测日志测试。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from evals.investigation_replay import LONG_REPLY_CASES  # noqa: E402
from plan_root_cause_hook import (  # noqa: E402
    DIAG_LOG_ENV,
    DIAG_LOG_MAX_BYTES,
    PLAN_CHALLENGE_REASON,
    _AGY_SUFFIX,
    evaluate_stop,
)


class StopHookLongReplyAndDiagnosticsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_anonymized_long_reply_replay_cases_and_single_hit_dedup(self) -> None:
        for key, user, reply, summary, focus in LONG_REPLY_CASES:
            payload = {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": f"conv-{key}",
                "lastUserInput": user,
                "last_assistant_message": reply,
                "turn_summary": summary,
            }
            guard = self.tmp_dir / f"guard-{key}.json"
            diag = self.tmp_dir / f"diag-{key}.jsonl"
            with self.subTest(key=key):
                first = evaluate_stop(payload, guard_cache_path=guard, diag_log_path=diag)
                if focus:
                    self.assertEqual(first.get("decision"), "continue")
                    self.assertIn(focus, first.get("reason", ""))
                    # 同方案节点二次调用必须被防重放行，确保最多拦截 1 次
                    second = evaluate_stop(payload, guard_cache_path=guard, diag_log_path=diag)
                    self.assertEqual(second, {})
                    records = [json.loads(ln) for ln in diag.read_text(encoding="utf-8").splitlines() if ln.strip()]
                    self.assertEqual(len(records), 2)
                    self.assertEqual(records[0]["decision"], "continue")
                    self.assertEqual(records[1]["decision"], "pass")
                    self.assertEqual(records[1]["reason_code"], "duplicate_guard")
                else:
                    self.assertEqual(first, {})
                    records = [json.loads(ln) for ln in diag.read_text(encoding="utf-8").splitlines() if ln.strip()]
                    self.assertEqual(len(records), 1)
                    self.assertEqual(records[0]["decision"], "pass")

    def test_systemic_plan_challenge_prompt_contract_and_host_suffix(self) -> None:
        prefix = "[Docs Harness 补查]"
        self.assertTrue(PLAN_CHALLENGE_REASON.startswith(prefix))
        body = PLAN_CHALLENGE_REASON[len(prefix):]
        self.assertGreaterEqual(len(body), 200)
        self.assertLessEqual(len(body), 260)
        for token in (
            "请对当前方案做 1 轮系统性全链路治本核查：",
            "① 查清根因与真源",
            "状态归属",
            "直接读一手源码核实",
            "② 顺着调用链查全",
            "区分实际执行到的调用和无关定义",
            "同类入口、上下游路径及调用方",
            "哪些一并修复、哪些排除及理由",
            "③ 在根因层做最小修复",
            "局部特判、假状态和临时兜底",
            "当前问题与同类场景如何验证",
            "④ 如实收口并守边界",
            "已核实无误直接维持方案收口",
            "未验证项标“待测”并给最小实验",
            "若原任务只要方案，不要改代码",
        ):
            self.assertIn(token, PLAN_CHALLENGE_REASON)

        _, user, reply, summary, _ = LONG_REPLY_CASES[0]
        agy_hit = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-plan-agy",
                "lastUserInput": user,
                "last_assistant_message": reply,
                "turn_summary": summary,
            },
            guard_cache_path=self.tmp_dir / "guard-plan-agy.json",
        )
        self.assertEqual(agy_hit, {"decision": "continue", "reason": PLAN_CHALLENGE_REASON + _AGY_SUFFIX})

        claude_hit = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "sess-plan-claude",
                "stop_hook_active": False,
                "prompt": user,
                "last_assistant_message": reply,
                "turn_summary": summary,
            },
            guard_cache_path=self.tmp_dir / "guard-plan-claude.json",
        )
        self.assertEqual(claude_hit, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})

    def test_manual_systemic_challenge_variant_is_exempt(self) -> None:
        _, _, long_reply, summary, _ = LONG_REPLY_CASES[0]
        res = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-manual",
                "lastUserInput": "这是系统性的治本方案吗",
                "last_assistant_message": long_reply,
                "turn_summary": summary,
            },
            guard_cache_path=self.tmp_dir / "guard-manual.json",
            diag_log_path=self.tmp_dir / "diag-manual.jsonl",
        )
        self.assertEqual(res, {})
        rec = json.loads((self.tmp_dir / "diag-manual.jsonl").read_text(encoding="utf-8").strip())
        self.assertEqual(rec["reason_code"], "manual_challenge")

    def test_diagnostic_log_privacy_rotation_disable_and_fail_open(self) -> None:
        script = ROOT / "scripts" / "plan_root_cause_hook.py"
        log_file = self.tmp_dir / "logs" / "stop-hook.jsonl"
        secret_prompt = "SECRET_USER_PROMPT_TOKEN_9981"
        secret_reply = "SECRET_ASSISTANT_BODY_TOKEN_7742 仅作只读说明。"
        payload = {
            "hookEventName": "Stop",
            "terminationReason": "NO_TOOL_CALL",
            "fullyIdle": True,
            "continuationActive": False,
            "conversationId": "raw-conv-id-should-be-hashed",
            "lastUserInput": secret_prompt,
            "last_assistant_message": secret_reply,
            "turn_summary": {"inspected_code": False, "edited_code": False},
        }
        env = {**os.environ, DIAG_LOG_ENV: str(log_file), "TMPDIR": str(self.tmp_dir)}
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc.stdout), {})
        raw_log = log_file.read_text(encoding="utf-8")
        # 严格校验不记录正文、原始会话 ID 或路径隐私
        self.assertNotIn(secret_prompt, raw_log)
        self.assertNotIn(secret_reply, raw_log)
        self.assertNotIn("raw-conv-id-should-be-hashed", raw_log)
        rec = json.loads(raw_log.strip())
        self.assertEqual(set(rec.keys()), {"ts", "dialect", "termination_reason", "session_hash", "decision", "reason_code", "duration_ms"})
        self.assertEqual(rec["dialect"], "antigravity")
        self.assertEqual(rec["termination_reason"], "NO_TOOL_CALL")
        self.assertEqual(rec["decision"], "pass")
        self.assertEqual(rec["reason_code"], "no_trigger")
        self.assertEqual(len(rec["session_hash"]), 12)
        self.assertGreaterEqual(rec["duration_ms"], 0.0)

        # 超过大小阈值触发自动轮转（生成 .1 备份，主日志重置为单条新记录）
        log_file.write_text("x" * (DIAG_LOG_MAX_BYTES + 16), encoding="utf-8")
        proc2 = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps({**payload, "terminationReason": "USER_CANCELED"}, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc2.stdout), {})
        self.assertTrue(log_file.with_name("stop-hook.jsonl.1").is_file())
        rotated_rec = json.loads(log_file.read_text(encoding="utf-8").strip())
        self.assertEqual(rotated_rec["reason_code"], "termination_not_no_tool_call")

        # 显式关闭日志不落盘
        off_log = self.tmp_dir / "should_not_exist.jsonl"
        env_off = {**os.environ, DIAG_LOG_ENV: "off", "TMPDIR": str(self.tmp_dir)}
        proc_off = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env_off, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc_off.stdout), {})
        self.assertFalse(off_log.exists())

        # 日志路径指向不可写目录时完全 fail-open，不影响 stdout 和退出码
        unwritable_dir = self.tmp_dir / "not_a_file_dir"
        unwritable_dir.mkdir()
        env_bad = {**os.environ, DIAG_LOG_ENV: str(unwritable_dir), "TMPDIR": str(self.tmp_dir)}
        proc_bad = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env_bad, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc_bad.stdout), {})


if __name__ == "__main__":
    unittest.main()
