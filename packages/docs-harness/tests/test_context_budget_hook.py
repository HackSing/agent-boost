"""Antigravity 上下文水位 PreInvocation 钩子与宿主规则/配置升级回归测试。"""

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
    evaluate_pre_invocation,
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

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_transcript(self, name: str, entries: list[dict]) -> Path:
        path = self.tmp_dir / name
        with path.open("w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        return path

    def _payload(self, transcript: Path, *, invocation_num: int = 0, user_input: str = "继续") -> dict:
        return {
            "hookEventName": "PreInvocation",
            "conversationId": "conv-demo-01",
            "transcriptPath": str(transcript),
            "artifactDirectoryPath": str(self.tmp_dir / "artifacts"),
            "invocationNum": invocation_num,
            "lastUserInput": user_input,
        }

    def test_thresholds_debounce_and_reset_after_compaction(self) -> None:
        # 1. 低于 200k 不提醒
        t_low = self._write_transcript("t_low.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 12_000, "cache_read_tokens": 140_000},
        ])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_low), state_path=self.state_path), {})

        # 2. 跨 200k 触发零 Token user_markdown 提醒，同档重复调用去重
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

        # 3. 跨 350k 再触发高水位提醒一次并去重
        t_350 = self._write_transcript("t_350.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 20_000, "cache_read_tokens": CONTEXT_HIGH_TOKENS},
        ])
        res_350 = evaluate_pre_invocation(self._payload(t_350), state_path=self.state_path)
        self.assertIn("370k", res_350["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_350), state_path=self.state_path), {})

        # 4. 发生 CHECKPOINT 自动/手动压缩后清空去重记录，再次跨 200k 重新提醒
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
        res_again = evaluate_pre_invocation(self._payload(t_again), state_path=self.state_path)
        self.assertIn("injectSteps", res_again)

        # 5. token 回落 < 120k 也重置状态
        t_reset = self._write_transcript("t_reset.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>hi</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": CONTEXT_RESET_TOKENS - 20_000},
        ])
        self.assertEqual(evaluate_pre_invocation(self._payload(t_reset), state_path=self.state_path), {})
        self.assertIn("injectSteps", evaluate_pre_invocation(self._payload(t_again), state_path=self.state_path))

    def test_skips_followup_invocations_subagents_and_large_tail_works_under_python_S(self) -> None:
        # 子智能体日志无 USER_INPUT，绝不提醒
        sub = self._write_transcript("sub.jsonl", [
            {"type": "SYSTEM_MESSAGE", "source": "SYSTEM_SDK", "content": "subagent start"},
            {"type": "PLANNER_RESPONSE", "input_tokens": 10_000, "cache_read_tokens": 380_000},
        ])
        self.assertIsNone(read_latest_context_tokens(sub))
        self.assertEqual(evaluate_pre_invocation(self._payload(sub), state_path=self.state_path), {})

        # 主会话超过 300 KB 日志，末尾读取依然准确，但 invocationNum > 0 或空输入必须直接放行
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

        # 端到端通过 python -S -X utf8 调用脚本
        hook_script = ROOT / "scripts" / "context_budget_hook.py"
        proc = subprocess.run(
            [sys.executable, "-S", "-X", "utf8", str(hook_script)],
            input=json.dumps(self._payload(big)),
            text=True, encoding="utf-8", capture_output=True, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertIn("260k", out["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"])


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

        # 用户显式禁用上下文钩子时，重装/升级必须尊重 enabled=false 不强制开启
        cfg[CONTEXT_HOOK_ENTRY_ID]["enabled"] = False
        cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        second = install_host_hook("antigravity", ROOT, home_dir=self.home, is_windows=True)
        self.assertEqual(second["changed"], [])
        cfg_after = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertIs(cfg_after[CONTEXT_HOOK_ENTRY_ID]["enabled"], False)

        # 升级回补：老 Antigravity 仅配 Stop Hook 时，默认升级保持原状，显式选择才补齐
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
            home_dir=home_legacy, is_windows=False,
        )
        self.assertIn(str(canonical_context_hook_script_path(home_legacy)), explicit["changed"])
        self.assertTrue(canonical_context_hook_script_path(home_legacy).is_file())
        self.assertIn(CONTEXT_HOOK_ENTRY_ID, json.loads(legacy_cfg.read_text(encoding="utf-8")))

        # 核查更新后的 Antigravity 受管规则关键条款
        rules_dir = antigravity_rules_dir(self.home)
        sub_text = (rules_dir / "docs-harness-antigravity-subagents.md").read_text(encoding="utf-8")
        out_text = (rules_dir / "docs-harness-output-rules.md").read_text(encoding="utf-8")
        self.assertIn("共享测试夹具与模拟服务构造签名", sub_text)
        self.assertIn("旧回归测试对齐涉及超过 2–3 个大测试文件", sub_text)
        self.assertIn("交互原型工程师", out_text)
        self.assertIn("复用该子智能体", out_text)

        # 非 Antigravity 宿主不安装 context_budget_hook.py
        claude_home = Path(self._tmp.name) / "claude"
        install_host_hook("claude-code", ROOT, home_dir=claude_home, is_windows=False)
        self.assertFalse(canonical_context_hook_script_path(claude_home).exists())


if __name__ == "__main__":
    unittest.main()
