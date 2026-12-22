"""脱敏回归套件：方案产物识别、内容 SHA-256 凭证、PreToolUse 交付前门禁与 Orca 主对话精细分流。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from plan_delivery_gate import (  # noqa: E402
    ATTESTATION_ENV,
    DIAG_LOG_ENV,
    PRE_TOOL_LOG_ENV,
    attest_plan_paths,
    extract_patch_paths,
    extract_shell_plan_writes,
    is_plan_artifact_path,
    is_worker_delivery_command,
    verify_plan_paths,
)
from plan_root_cause_hook import (  # noqa: E402
    DIAG_LOG_MAX_BYTES,
    PLAN_CHALLENGE_REASON,
    evaluate_pre_tool_use,
    evaluate_stop,
)


def _init_git_repo(repo: Path) -> None:
    env = {
        **os.environ,
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
    }
    subprocess.run(["git", "init", "-q"], cwd=str(repo), env=env, check=True)
    (repo / "README.md").write_text("# Sample Repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=str(repo), env=env, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=str(repo), env=env, check=True)


class PlanDeliveryGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name).resolve()
        self.repo = self.tmp_dir / "sample-repo"
        self.repo.mkdir()
        _init_git_repo(self.repo)
        self.bot_dir = self.tmp_dir / ".orca" / "bots" / "coordinator"
        self.bot_dir.mkdir(parents=True)
        self.attest = self.tmp_dir / "state" / "attestations.json"
        self.guard = self.tmp_dir / "guard.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_jsonl(self, name: str, entries: list[dict]) -> str:
        path = self.tmp_dir / name
        with path.open("w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        return str(path)

    def _read_diag(self, path: Path) -> list[dict]:
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]

    def test_plan_path_classification_and_exclusions(self) -> None:
        for positive in (
            "docs/plans/auth-refactor.md",
            "docs/plans/auth-refactor.json",
            "plans/cache-cleanup.md",
            ".docs-harness/plans/migration-v2.md",
            "/workspace/app/docs/plans/worker-gate.md",
            "brain/conv-1/implementation_plan.md",
        ):
            self.assertTrue(is_plan_artifact_path(positive), positive)

        for negative in (
            "README.md",
            "CHANGELOG.md",
            "docs/plans/README.md",
            "docs/plans/archive/old-plan.md",
            "plans/README.md",
            "docs/notes/plan-draft.md",
            "docs/reports/2026-plan.md",
            ".docs-harness/reports/2026-plan.md",
            "tests/fixtures/docs/plans/sample.md",
            ".docs-harness/inputs/plans/draft.json",
            ".docs-harness/reports/plans/summary.md",
            ".docs-harness/tasks/plans/task.md",
            "brain/conv-1/ui_mockup_plan.md",
        ):
            self.assertFalse(is_plan_artifact_path(negative), negative)

    def test_shell_python_and_apply_patch_plan_write_detection(self) -> None:
        w1, p1, r1 = extract_shell_plan_writes("cat <<'EOF' > docs/plans/sync-fix.md\n# Plan\nEOF")
        self.assertTrue(w1)
        self.assertEqual(p1, ["docs/plans/sync-fix.md"])
        self.assertEqual(r1, [])

        w2, p2, _ = extract_shell_plan_writes(
            "python3 -c \"from pathlib import Path; Path('docs/plans/sync-fix.md').write_text('# v2')\""
        )
        self.assertTrue(w2)
        self.assertEqual(p2, ["docs/plans/sync-fix.md"])

        dry = "python scripts/harness.py plan create --output docs/plans/p.json --dry-run > check.log"
        self.assertFalse(extract_shell_plan_writes(dry)[0])
        self.assertFalse(extract_shell_plan_writes("echo python scripts/harness.py plan create")[0])

        w3, p3, r3 = extract_shell_plan_writes("cat docs/plans/sync-fix.md | head -n 40")
        self.assertFalse(w3)
        self.assertEqual(p3, [])
        self.assertEqual(r3, ["docs/plans/sync-fix.md"])

        # Real shell/script writers must still trigger.
        for write_cmd, expected in (
            ("echo '# v2' > docs/plans/redir.md", ["docs/plans/redir.md"]),
            ("echo '# v2' >> 'docs/plans/append.md'", ["docs/plans/append.md"]),
            ("echo '# v2'>docs/plans/nospace.md", ["docs/plans/nospace.md"]),
            ("cat docs/plans/src.md | tee -a docs/plans/dst.md", ["docs/plans/dst.md"]),
            ("cp -f /tmp/draft.md docs/plans/copied.md", ["docs/plans/copied.md"]),
            ("mv /tmp/draft.md docs/plans/moved.md", ["docs/plans/moved.md"]),
            ("sed -i 's/a/b/' docs/plans/sed.md", ["docs/plans/sed.md"]),
            ("perl -pi -e 's/a/b/' docs/plans/perl.md", ["docs/plans/perl.md"]),
            ("node -e \"require('fs').writeFileSync('docs/plans/node.md', '# hi')\"", ["docs/plans/node.md"]),
            ("python3 - <<'EOF'\nfrom pathlib import Path\nPath('docs/plans/heredoc-py.md').write_text('# hi')\nEOF", ["docs/plans/heredoc-py.md"]),
            ("python scripts/harness.py plan create --dry-run; echo x > docs/plans/after-dry.md", ["docs/plans/after-dry.md"]),
            ("git show HEAD:docs/plans/old.md > docs/plans/new.md", ["docs/plans/new.md"]),
        ):
            with self.subTest(write_cmd=write_cmd):
                w, p, _ = extract_shell_plan_writes(write_cmd)
                self.assertTrue(w)
                self.assertEqual(p, expected)

        # Bare '>' in quotes/comments/arrows/fd redirects/heredocs and git operations must not trigger.
        for safe_cmd in (
            "git add -- 'docs/plans/old.json' 'docs/plans/old.md'",
            "git commit -m 'chore: flow a -> docs/plans/old.md' -- docs/plans/old.md",
            "git diff -- docs/plans/old.md | grep '<!-- end -->'",
            "git show HEAD:docs/plans/old.md 2>&1",
            "git show HEAD:docs/plans/old.md > /tmp/old.md",
            "cat docs/plans/old.md # comment > docs/plans/other.md",
            "cat <<'EOF' > /tmp/patch.txt\n<!-- docs-harness:plans-index:end -->\ndocs/plans/old.md\nEOF",
            "echo \"docs/plans/old.md\" > /tmp/out.txt",
            "cp docs/plans/old.md /tmp/backup.md",
            "echo \"write_text('docs/plans/old.md')\"",
            "python3 -c \"if 2 > 1: print('docs/plans/old.md -> ok')\"",
            "git add docs/plans/old.md; python3 -c \"open('/tmp/out.txt', 'w').write('ok')\"",
            "python3 scripts/read.py <<'EOF'\nPath('docs/plans/old.md').write_text('data')\nEOF",
            "cat <<'EOF' > /tmp/note.txt\ndon't forget docs/plans/old.md\nEOF\necho \"a -> docs/plans/old.md\"",
        ):
            with self.subTest(safe_cmd=safe_cmd):
                w, p, _ = extract_shell_plan_writes(safe_cmd)
                self.assertFalse(w)
                self.assertEqual(p, [])

        patch = "*** Begin Patch\n*** Add File: docs/plans/patch-plan.md\n+# Plan\n*** End Patch\n"
        self.assertEqual(extract_patch_paths(patch), ["docs/plans/patch-plan.md"])

    def test_worker_delivery_command_classifier(self) -> None:
        self.assertTrue(is_worker_delivery_command(
            "orca orchestration send --from orca_session_id:w1 --type worker_done --subject 'Done' --body 'ok' --outcome succeeded"
        ))
        self.assertTrue(is_worker_delivery_command(
            "sh -c \"orca-dev orchestration send --type=worker_done --report-path docs/plans/a.md --body 'done'\""
        ))
        self.assertTrue(is_worker_delivery_command(
            "pwsh -NoProfile -Command \"& 'C:\\Tools\\orca.exe' orchestration send --type worker_done --body 'a; b' --outcome succeeded\""
        ))
        self.assertTrue(is_worker_delivery_command(
            "$orca = 'C:\\Tools\\orca.exe'; & $orca orchestration send --type worker_done --body 'done' --outcome succeeded"
        ))
        self.assertFalse(is_worker_delivery_command(
            "orca orchestration send --from orca_session_id:w1 --type worker_done --outcome failed --body 'blocked'"
        ))
        self.assertFalse(is_worker_delivery_command("orca orchestration ask --from s1 --question 'which?'"))
        self.assertFalse(is_worker_delivery_command("orca orchestration task-update --from s1 --note 'working'"))
        self.assertFalse(is_worker_delivery_command("echo 'orca orchestration send --type worker_done'"))

    def test_pre_tool_use_blocks_before_worker_done_then_attests_and_invalidates_on_revision(self) -> None:
        plan_file = self.repo / "docs" / "plans" / "queue-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Queue Fix Plan v1\nRoot cause analysis.\n", encoding="utf-8")

        tpath = self._write_jsonl("worker_t1.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "调研并输出队列修复方案"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "cat <<'EOF' > docs/plans/queue-fix.md\n# Queue Fix Plan v1\nEOF"})}},
        ])
        deliver_cmd = (
            "orca orchestration send --from orca_session_id:worker1 --type worker_done "
            f"--subject 'Plan ready' --body '方案已写入 docs/plans/queue-fix.md，约280字摘要完成。' "
            f"--report-path '{plan_file}' --outcome succeeded"
        )
        pre_log = self.tmp_dir / "pre-tool.jsonl"
        stop_log = self.tmp_dir / "stop.jsonl"
        pre_payload = {
            "hook_event_name": "PreToolUse",
            "session_id": "codex-worker-1",
            "turn_id": "turn-1",
            "cwd": str(self.repo),
            "transcript_path": tpath,
            "tool_name": "exec_command",
            "tool_input": {"cmd": deliver_cmd},
        }

        # 1. 首次 worker_done 在执行前被 PreToolUse 阻断并下发版本 A 治本核查清单
        first = evaluate_pre_tool_use(pre_payload, attestation_path=self.attest, diag_log_path=pre_log)
        self.assertEqual(first["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(first["hookSpecificOutput"]["permissionDecisionReason"], PLAN_CHALLENGE_REASON)

        # 2. 工作助手完成 1 轮治本复核并修订方案后，同回合重试 worker_done 放行并签发新内容 SHA-256 凭证
        plan_file.write_text("# Queue Fix Plan v1 (reviewed)\nVerified root cause + caller matrix.\n", encoding="utf-8")
        second = evaluate_pre_tool_use(pre_payload, attestation_path=self.attest, diag_log_path=pre_log)
        self.assertEqual(second, {})
        ver = verify_plan_paths([plan_file], store_path=self.attest)
        self.assertEqual(len(ver["verified"]), 1)

        # 3. 同一回合结束时 Stop 钩子核对实时 SHA-256 已通过，避免重复二次拦截
        stop_after = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-worker-1",
                "turn_id": "turn-1",
                "cwd": str(self.repo),
                "transcript_path": tpath,
                "stop_hook_active": False,
                "last_assistant_message": "已完成方案核查并向协调端回报，摘要约260字。",
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
            diag_log_path=stop_log,
        )
        self.assertEqual(stop_after, {})
        self.assertEqual(self._read_diag(stop_log)[-1]["reason_code"], "verified_plan_artifact")

        # 4. 下一回合用 Python 脚本修订方案后，内容哈希变化导致旧凭证自动失效，再次交付前必须重新复核
        plan_file.write_text("# Queue Fix Plan v2\nChanged target architecture.\n", encoding="utf-8")
        tpath2 = self._write_jsonl("worker_t2.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "按新要求补充修订方案"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "python3 -c \"from pathlib import Path; Path('docs/plans/queue-fix.md').write_text('# v2')\""})}},
        ])
        third = evaluate_pre_tool_use(
            {**pre_payload, "turn_id": "turn-2", "transcript_path": tpath2},
            attestation_path=self.attest,
            diag_log_path=pre_log,
        )
        self.assertEqual(third["hookSpecificOutput"]["permissionDecision"], "deny")
        pre_records = self._read_diag(pre_log)
        self.assertEqual([r["reason_code"] for r in pre_records], [
            "plan_delivery_gate", "plan_delivery_attested", "plan_delivery_stale_plan",
        ])

    def test_worker_stop_catches_short_summary_with_shell_or_apply_patch_plan_and_attests_on_followup(self) -> None:
        plan_file = self.repo / "docs" / "plans" / "short-summary-plan.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Short Summary Plan\nDetails.\n", encoding="utf-8")

        # 模拟工作助手经 shell/Python 写方案且最终摘要仅 ~270 字
        short_reply = (
            "已完成排查并将方案写入 docs/plans/short-summary-plan.md。"
            "本次整理了核心调用链路、影响范围与回滚策略，未修改任何业务代码，等待确认后进入实施阶段。"
            "如需调整边界范围或拆分实施批次，请直接告知。"
        )
        self.assertLess(len(short_reply), 330)
        tpath = self._write_jsonl("worker_short.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "输出一份隔离方案文档"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "python3 -c \"open('docs/plans/short-summary-plan.md', 'w').write('# plan')\""})}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": short_reply}]}},
        ])
        diag = self.tmp_dir / "worker_short_diag.jsonl"
        blocked = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-worker-short",
                "turn_id": "turn-a",
                "cwd": str(self.repo),
                "transcript_path": tpath,
                "stop_hook_active": False,
                "last_assistant_message": short_reply,
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
            diag_log_path=diag,
        )
        self.assertEqual(blocked, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "plan_artifact_gate")

        # 复核完成后 Stop 二次回调（stop_hook_active=True）自动签发内容 SHA-256 凭证并放行
        followup = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-worker-short",
                "turn_id": "turn-a",
                "cwd": str(self.repo),
                "transcript_path": tpath,
                "stop_hook_active": True,
                "last_assistant_message": "已完成系统性治本复核，方案维持并补齐调用链核对。",
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
            diag_log_path=diag,
        )
        self.assertEqual(followup, {})
        self.assertEqual(len(verify_plan_paths([plan_file], store_path=self.attest)["verified"]), 1)

        # apply_patch 仅修改方案文件时不得被误判为 edited_code
        patch_plan = self.repo / "docs" / "plans" / "patch-only.md"
        patch_plan.write_text("# Patch Plan\n", encoding="utf-8")
        tpath_patch = self._write_jsonl("worker_patch.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "起草方案"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "apply_patch", "input": "*** Begin Patch\n*** Add File: docs/plans/patch-only.md\n+# Patch Plan\n*** End Patch\n"}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已写入 docs/plans/patch-only.md。"}]}},
        ])
        hit_patch = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-worker-patch",
                "turn_id": "turn-p",
                "cwd": str(self.repo),
                "transcript_path": tpath_patch,
                "stop_hook_active": False,
                "last_assistant_message": "已写入 docs/plans/patch-only.md。",
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
        )
        self.assertEqual(hit_patch, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})

    def test_orca_bot_four_way_routing_dispatch_verified_unverified_and_stale(self) -> None:
        plan_file = self.repo / "docs" / "plans" / "coord-plan.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Coordinated Plan v1\n", encoding="utf-8")
        diag = self.tmp_dir / "bot_diag.jsonl"

        # 1. 纯派发 -> 放行 (orca_bot_dispatch_exempt)
        dispatch_t = self._write_jsonl("bot_dispatch.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "帮我派助手出个方案"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "orca orchestration worker-start --spec 'draft plan' --agent codex"})}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已派发工作助手排查并起草方案，完成后第一时间向你汇总。"}]}},
        ])
        res_dispatch = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-1", "turn_id": "b1", "cwd": str(self.bot_dir), "transcript_path": dispatch_t, "stop_hook_active": False},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_dispatch, {})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "orca_bot_dispatch_exempt")

        # 2. 实质性长方案汇总但产物未核验 -> 拦截 1 轮 (orca_bot_unverified_plan)
        long_summary = (
            f"## 方案汇总\n工作助手已完成调研并输出 `{plan_file}`。\n"
            "### 根因分析\n根因出在事件顺序与缓存状态未按内容哈希校验。\n"
            "### 修复方案\n1. 在交付前钩子拦截未复核的方案提交；\n"
            "2. 在协调端按当前文件内容哈希核验凭证；\n"
            "3. 补齐主对话四类分流与脱敏回归测试，确认后即可进入实施。"
        )
        unverified_t = self._write_jsonl("bot_unverified.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": f"worker_done: {plan_file}"}]}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": long_summary}]}},
        ])
        res_unverified = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-2", "turn_id": "b2", "cwd": str(self.bot_dir), "transcript_path": unverified_t, "stop_hook_active": False},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_unverified, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "orca_bot_unverified_plan")

        # 3. 工作助手已完成治本复核（签发当前哈希凭证），主对话汇总同一方案（含仅写相对路径 docs/plans/coord-plan.md）-> 放行 (verified_plan_artifact)
        attest_plan_paths([plan_file], session_hash="workerhash01", via="pre_tool_use_review", store_path=self.attest)
        rel_summary = long_summary.replace(str(plan_file), "docs/plans/coord-plan.md")
        verified_t = self._write_jsonl("bot_verified.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "worker_done: docs/plans/coord-plan.md"}]}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": rel_summary}]}},
        ])
        res_verified = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-3", "turn_id": "b3", "cwd": str(self.bot_dir), "transcript_path": verified_t, "stop_hook_active": False},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_verified, {})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "verified_plan_artifact")

        # 4. 方案文件被静默改写导致内容哈希变更 -> 主对话再次汇总时自动拦截 (orca_bot_stale_plan)
        plan_file.write_text("# Coordinated Plan v2 (tampered after review)\n", encoding="utf-8")
        res_stale = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-4", "turn_id": "b4", "cwd": str(self.bot_dir), "transcript_path": verified_t, "stop_hook_active": False},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_stale, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "orca_bot_stale_plan")

        # 5. 无落盘方案文件的纯口头回复不靠猜词拦截 (no_trigger)
        inline_plan = (
            "## 修复方案\n根因是主链路未做内容指纹校验，建议按两步修改：\n"
            "1. 在交付前钩子增加基于文件哈希的门禁拦截；\n"
            "2. 补齐单测与集成验证，确认后开始改动。"
        )
        res_inline = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-5", "turn_id": "b5", "cwd": str(self.bot_dir), "stop_hook_active": False, "last_assistant_message": inline_plan},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_inline, {})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "no_trigger")

        # 6. 日常简答 / 普通文档 -> 放行 (no_trigger)
        res_casual = evaluate_stop(
            {"hook_event_name": "Stop", "session_id": "bot-6", "turn_id": "b6", "cwd": str(self.bot_dir), "stop_hook_active": False, "last_assistant_message": "好的，CI 目前已通过，还有其他需要吗？"},
            guard_cache_path=self.guard, attestation_path=self.attest, diag_log_path=diag,
        )
        self.assertEqual(res_casual, {})
        self.assertEqual(self._read_diag(diag)[-1]["reason_code"], "no_trigger")

    def test_normal_docs_and_code_closeout_do_not_trigger(self) -> None:
        (self.repo / "CHANGELOG.md").write_text("## Unreleased\n- note\n", encoding="utf-8")
        (self.repo / "docs" / "plans").mkdir(parents=True)
        (self.repo / "docs" / "plans" / "README.md").write_text("# Plans Index\n", encoding="utf-8")
        tpath = self._write_jsonl("normal_doc.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "更新 README 和 CHANGELOG"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "echo '- note' >> CHANGELOG.md"})}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已更新 CHANGELOG.md 与 docs/plans/README.md。"}]}},
        ])
        self.assertEqual(
            evaluate_stop({"hook_event_name": "Stop", "session_id": "doc-1", "turn_id": "d1", "cwd": str(self.repo), "transcript_path": tpath, "stop_hook_active": False}, guard_cache_path=self.guard, attestation_path=self.attest),
            {},
        )
        # 改码收尾的 worker_done 不阻断
        code_t = self._write_jsonl("code_done.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "修完这个 bug"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "apply_patch", "input": "*** Begin Patch\n*** Update File: src/app.py\n+x = 1\n*** End Patch\n"}},
        ])
        self.assertEqual(
            evaluate_pre_tool_use(
                {
                    "hook_event_name": "PreToolUse", "session_id": "code-1", "turn_id": "c1",
                    "cwd": str(self.repo), "transcript_path": code_t, "tool_name": "Bash",
                    "tool_input": {"command": "orca orchestration send --type worker_done --body '已修复 src/app.py 并测试通过' --outcome succeeded"},
                },
                attestation_path=self.attest,
            ),
            {},
        )

    def test_resolve_skips_urls_and_unc_and_normalizes_windows_file_uri(self) -> None:
        from unittest import mock
        from plan_delivery_gate import resolve_candidate_plan_paths

        plan_file = self.repo / "docs" / "plans" / "win-uri-plan.md"
        plan_file.parent.mkdir(parents=True, exist_ok=True)
        plan_file.write_text("# Win URI Plan\n", encoding="utf-8")
        # 1. URLs and UNC paths never trigger Path.is_dir() when no relative plan paths exist
        with mock.patch.object(Path, "is_dir", side_effect=AssertionError("is_dir must not be called")):
            res, hints = resolve_candidate_plan_paths(
                [], [], extra_text="See https://github.com/org/repo and //bad-host/share/file"
            )
            self.assertEqual((res, hints), ([], []))
        # 2. Even with a relative plan path, URLs/UNC paths are ignored and never probed,
        #    while file:/// drive URIs resolve cleanly (POSIX & Windows-style)
        checked: list[str] = []
        orig_is_dir = Path.is_dir

        def spy_is_dir(p: Path) -> bool:
            checked.append(str(p))
            if str(p).replace("\\", "/").startswith("//"):
                raise AssertionError(f"UNC probed: {p}")
            return orig_is_dir(p)

        with mock.patch.object(Path, "is_dir", autospec=True, side_effect=spy_is_dir):
            res2, hints2 = resolve_candidate_plan_paths(
                ["docs/plans/win-uri-plan.md"],
                [str(self.repo)],
                extra_text="https://github.com/org/repo https://example.invalid/a //smb.invalid/share \\\\srv\\share",
            )
        self.assertEqual(res2, [plan_file.resolve()])
        self.assertEqual(hints2, [])
        self.assertFalse(any("github.com" in x or "smb.invalid" in x or "srv" in x for x in checked))
        # 3. UNC raw path never crashes or probes network
        res3, hints3 = resolve_candidate_plan_paths(["//smb.invalid/share/docs/plans/x.md"], [])
        self.assertEqual(res3, [])
        self.assertEqual(hints3, ["docs/plans/x.md"])
        # 4. Windows file:/// drive URI strips the leading slash
        win_uri_norm = resolve_candidate_plan_paths.__globals__["_norm"]("file:///d:/Project/repo/docs/plans/a.md")
        self.assertEqual(win_uri_norm, "d:/Project/repo/docs/plans/a.md")
        # 5. OSError from is_dir is safely contained (fail-safe False)
        with mock.patch.object(Path, "is_dir", side_effect=OSError(53, "network path not found")):
            res4, hints4 = resolve_candidate_plan_paths(["docs/plans/missing.md"], [str(self.repo)])
        self.assertEqual(res4, [])
        self.assertEqual(hints4, ["docs/plans/missing.md"])

    def test_antigravity_and_dsh_pre_tool_use_and_privacy_diag_log(self) -> None:
        plan_file = self.repo / "plans" / "agy-plan.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# AGY Plan\n", encoding="utf-8")

        # Antigravity PreToolUse 子进程协议与隐私安全日志验证
        script = ROOT / "scripts" / "plan_root_cause_hook.py"
        pre_log = self.tmp_dir / "logs" / "pre-tool-hook.jsonl"
        secret_body = "PRIVATE_BODY_SECRET_8821"
        agy_payload = {
            "hookEventName": "PreToolUse",
            "conversationId": "raw-agy-conv-should-be-hashed",
            "cwd": str(self.repo),
            "toolCall": {
                "id": "call-1",
                "name": "run_command",
                "args": {"CommandLine": f"orca orchestration send --type worker_done --body '{secret_body}' --report-path '{plan_file}' --outcome succeeded"},
            },
        }
        env = {
            **os.environ,
            ATTESTATION_ENV: str(self.attest),
            PRE_TOOL_LOG_ENV: str(pre_log),
            "TMPDIR": str(self.tmp_dir),
        }
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(agy_payload, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        out = json.loads(proc.stdout)
        self.assertEqual(out, {"decision": "deny", "reason": PLAN_CHALLENGE_REASON})
        raw_log = pre_log.read_text(encoding="utf-8")
        self.assertNotIn(secret_body, raw_log)
        self.assertNotIn("raw-agy-conv-should-be-hashed", raw_log)
        self.assertNotIn(str(self.repo), raw_log)
        rec = json.loads(raw_log.strip())
        self.assertEqual(set(rec.keys()), {"ts", "event", "dialect", "session_hash", "decision", "reason_code", "duration_ms"})
        self.assertEqual(rec["event"], "PreToolUse")
        self.assertEqual(rec["dialect"], "antigravity")
        self.assertEqual(rec["decision"], "deny")
        self.assertEqual(rec["reason_code"], "plan_delivery_gate")

        # 非交付命令在 PreToolUse 快路径直接放行，严禁读取对话记录
        from unittest import mock
        import plan_root_cause_hook as hook_mod

        with mock.patch.object(hook_mod, "_read_jsonl", side_effect=AssertionError("must not read transcript")):
            fast_pass = evaluate_pre_tool_use(
                {
                    "hookEventName": "PreToolUse",
                    "conversationId": "conv-fast-pass",
                    "transcriptPath": str(self.tmp_dir / "huge.jsonl"),
                    "toolCall": {"name": "run_command", "args": {"CommandLine": "git status"}},
                },
                attestation_path=self.attest,
            )
            self.assertEqual(fast_pass, {})

        # 日志轮转 & 关闭开关
        pre_log.write_text("x" * (DIAG_LOG_MAX_BYTES + 8), encoding="utf-8")
        proc2 = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps({**agy_payload, "toolCall": {"name": "run_command", "args": {"CommandLine": "git status"}}}, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc2.stdout), {})
        self.assertTrue(pre_log.with_name("pre-tool-hook.jsonl.1").is_file())

        off_env = {**env, DIAG_LOG_ENV: "off"}
        off_log = self.tmp_dir / "logs" / "never-written.jsonl"
        off_env[PRE_TOOL_LOG_ENV] = str(off_log)
        subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(agy_payload, ensure_ascii=False),
            env=off_env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertFalse(off_log.exists())

        # DSH tools/pre-execute 真实拦截验证
        node = shutil.which("node")
        if node:
            dsh_plan = self.repo / "docs" / "plans" / "dsh-plan.md"
            dsh_plan.parent.mkdir(parents=True, exist_ok=True)
            dsh_plan.write_text("# DSH Plan\n", encoding="utf-8")
            plugin_url = (ROOT / "scripts" / "dsh_root_cause_plugin.mjs").resolve().as_uri()
            js = (
                f"import {{ apply }} from {json.dumps(plugin_url)};\n"
                "const listeners = {};\n"
                "const ctx = { on: (ev, fn) => { listeners[ev] = fn; }, effect: (fn) => fn() };\n"
                f"apply(ctx, {{ hookScript: {json.dumps(str(script))}, timeoutMs: 8000 }});\n"
                f"const agent = {{ session: {{ header: {{ id: 'dsh-w1', cwd: {json.dumps(str(self.repo))} }}, events: [{{ type: 'user/message', data: {{ source: {{ kind: 'user' }}, content: [{{ type: 'text', text: '起草方案' }}] }} }}] }} }};\n"
                f"const cmd = {json.dumps(f'orca orchestration send --type worker_done --report-path {dsh_plan.as_posix()} --body done --outcome succeeded')};\n"
                "const r1 = await listeners['tools/pre-execute']({ name: 'bash', arguments: { command: cmd }, agent, log: { turn: 1 } }, async () => ({ kind: 'allow' }));\n"
                "const r2 = await listeners['tools/pre-execute']({ name: 'bash', arguments: { command: cmd }, agent, log: { turn: 1 } }, async () => ({ kind: 'allow' }));\n"
                "console.log(JSON.stringify({ r1, r2 }));\n"
            )
            dsh_proc = subprocess.run(
                [node, "--input-type=module", "-e", js],
                env={**os.environ, ATTESTATION_ENV: str(self.attest), DIAG_LOG_ENV: "off"},
                text=True, encoding="utf-8", capture_output=True, check=True,
            )
            dsh_out = json.loads(dsh_proc.stdout.strip())
            self.assertEqual(dsh_out["r1"]["kind"], "deny")
            self.assertIn("[Docs Harness 补查]", dsh_out["r1"]["reason"])
            self.assertEqual(dsh_out["r2"]["kind"], "allow")


if __name__ == "__main__":
    unittest.main()
