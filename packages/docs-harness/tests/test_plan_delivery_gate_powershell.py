"""Regression tests for PowerShell and Windows shell parsing in plan_delivery_gate."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from plan_delivery_gate import (  # noqa: E402
    extract_shell_plan_writes,
    is_worker_delivery_command,
    plan_invocations,
)
from plan_root_cause_hook import evaluate_stop  # noqa: E402


class PowerShellPlanGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name).resolve()
        self.repo = self.tmp_dir / "sample-repo"
        self.repo.mkdir()
        self.attest = self.tmp_dir / "state" / "attestations.json"
        self.guard = self.tmp_dir / "guard.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_powershell_and_windows_harness_plan_write_detection(self) -> None:
        target_plan = "docs/plans/zbuddy-mfg-tool-size-and-architecture.json"
        positives = [
            (
                "$py = 'C:\\Users\\freed\\AppData\\Local\\Programs\\Python\\Python310\\python.exe'; "
                "& $py scripts/harness.py plan create --target . --selection 'sha256:abc' "
                "--content .docs-harness/inputs/mfg-tool-shrink-plan.json "
                f"--output {target_plan} --json",
                [target_plan],
            ),
            (
                "$PY='C:\\Program Files\\Python311\\python.exe'; &$PY scripts\\harness.py plan create "
                "--output docs\\plans\\win-backslashes.json --json",
                ["docs/plans/win-backslashes.json"],
            ),
            (
                "${py} = \"C:\\Users\\dev\\python.exe\"\n& ${py} -X utf8 'scripts/harness.py' plan amend "
                "--plan \"docs\\plans\\win-amend.json\" --reason \"a; b\"",
                ["docs/plans/win-amend.json"],
            ),
            (
                "& 'C:\\Users\\dev\\python.exe' scripts/harness.py plan create --output docs/plans/quoted-abs.json",
                ["docs/plans/quoted-abs.json"],
            ),
            (
                "&'C:\\Program Files\\Python310\\python.exe' \"scripts\\harness.py\" plan create "
                "--output docs/plans/no-space-amp.json",
                ["docs/plans/no-space-amp.json"],
            ),
            (
                "C:\\Users\\dev\\python.exe scripts\\harness.py plan create --output docs\\plans\\bare-win.json",
                ["docs/plans/bare-win.json"],
            ),
            (
                "py -3 scripts/harness.py plan create --output docs/plans/py-launcher.json",
                ["docs/plans/py-launcher.json"],
            ),
            (
                "py -3.11-64 -W ignore scripts\\harness.py plan create --output docs\\plans\\py-flags.json",
                ["docs/plans/py-flags.json"],
            ),
            (
                "$env:PY = 'C:\\Users\\dev\\python.exe'; & $env:PY scripts/harness.py plan create "
                "--output docs/plans/env-var.json",
                ["docs/plans/env-var.json"],
            ),
            (
                "$py = (Get-Command python -ErrorAction SilentlyContinue).Source; "
                "& $py scripts/harness.py plan create --output docs/plans/get-cmd.json",
                ["docs/plans/get-cmd.json"],
            ),
            (
                "$py = 'C:\\Users\\dev\\python.exe'; $h = 'scripts/harness.py'; $out = 'docs/plans/vars.json'; "
                "& $py $h plan create --output $out",
                ["docs/plans/vars.json"],
            ),
            (
                "pwsh -NoProfile -Command \"$py = 'C:\\Users\\dev\\python.exe'; "
                "& $py scripts\\harness.py plan create --output docs\\plans\\pwsh-wrap.json\"",
                ["docs/plans/pwsh-wrap.json"],
            ),
            (
                "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "
                "\"& 'C:\\Users\\dev\\python.exe' scripts/harness.py plan create "
                "--output docs/plans/ps-wrap.json | Out-Null\"",
                ["docs/plans/ps-wrap.json"],
            ),
            (
                "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create `\n"
                "  --target . `\n  --output docs/plans/multiline.json",
                ["docs/plans/multiline.json"],
            ),
            (
                "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create "
                "--output docs/plans/unc-ignored.json --target \\\\server\\share",
                [],
            ),
        ]
        for cmd, expected_paths in positives:
            with self.subTest(cmd=cmd):
                self.assertEqual(extract_shell_plan_writes(cmd), (True, expected_paths, []))

        negatives = [
            "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create --output docs/plans/p.json --dry-run",
            "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create --help",
            "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create -h",
            "$py = 'C:\\Users\\dev\\python.exe'; $flag = '--dry-run'; & $py scripts/harness.py plan create $flag",
            "$py = 'C:\\Users\\dev\\python.exe'; $py = 'echo'; & $py scripts/harness.py plan create --output docs/plans/p.json",
            "$py = 'C:\\Users\\dev\\python.exe'; $py = (Get-Command pwsh).Source; & $py scripts/harness.py plan create",
            "$py = 'C:\\Users\\dev\\python.exe'; Write-Output \"& $py scripts/harness.py plan create --output docs/plans/p.json\"",
            "echo \"$py = 'C:\\Users\\dev\\python.exe'; & $py scripts/harness.py plan create --output docs/plans/p.json\"",
            "echo 'foo; python scripts/harness.py plan create --output docs/plans/p.json'",
            "& 'C:\\Users\\dev\\python.exe' -c \"print('scripts/harness.py plan create')\"",
            "& 'C:\\Users\\dev\\python.exe' -c harness.py plan create",
            "& $unknown scripts/harness.py plan create --output docs/plans/p.json",
            "py -3 scripts/harness.py plan show",
            "pwsh -Command \"py -3 scripts/harness.py plan create --output docs/plans/p.json --dry-run\"",
        ]
        for cmd in negatives:
            with self.subTest(neg=cmd):
                self.assertEqual(extract_shell_plan_writes(cmd), (False, [], []))

        # Exact backslashes survive Windows quotes and UNC prefixes are not collapsed.
        calls = plan_invocations(
            "$py = 'C:\\Users\\dev\\python.exe'; & $py scripts\\harness.py plan create "
            "--target \"\\\\server\\share\" --output \"docs\\plans\\a.json\""
        )
        self.assertEqual(len(calls), 1)
        self.assertIn("\\\\server\\share", calls[0])
        self.assertIn("docs\\plans\\a.json", calls[0])

    def test_powershell_worker_delivery_and_antigravity_stop_end_to_end(self) -> None:
        self.assertTrue(is_worker_delivery_command(
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "
            "\"& 'C:\\Tools\\orca.exe' orchestration send --type worker_done --body 'a; b' --outcome succeeded\""
        ))
        self.assertTrue(is_worker_delivery_command(
            "$orca = 'C:\\Tools\\orca.exe'; & $orca orchestration send --type worker_done --body 'done' --outcome succeeded"
        ))

        plan_file = self.repo / "docs" / "plans" / "zbuddy-mfg-tool-size-and-architecture.json"
        plan_file.parent.mkdir(parents=True, exist_ok=True)
        plan_file.write_text('{"title":"demo"}\n', encoding="utf-8")
        ps_cmd = (
            "$py = 'C:\\Users\\freed\\AppData\\Local\\Programs\\Python\\Python310\\python.exe'; "
            "& $py scripts/harness.py plan create --target . --selection 'sha256:abc' "
            "--content .docs-harness/inputs/mfg-tool-shrink-plan.json "
            "--output docs/plans/zbuddy-mfg-tool-size-and-architecture.json --json"
        )
        tpath = self.tmp_dir / "agy_ps_plan.jsonl"
        entries = [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n出瘦身方案\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "run_command", "args": {"CommandLine": json.dumps(ps_cmd)}},
                {"name": "write_file", "args": {"Path": json.dumps(str(self.repo / ".docs-harness/reports/2026-12-22-plan.md"))}},
            ]},
            {"type": "PLANNER_RESPONSE", "content": "方案已落盘。"},
        ]
        tpath.write_text("\n".join(json.dumps(item, ensure_ascii=False) for item in entries) + "\n", encoding="utf-8")
        diag = self.tmp_dir / "agy_ps_stop.jsonl"
        res = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-agy-ps",
                "cwd": str(self.repo),
                "transcriptPath": str(tpath),
                "lastUserInput": "出瘦身方案",
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
            diag_log_path=diag,
        )
        self.assertEqual(res.get("decision"), "continue")
        rec = json.loads(diag.read_text(encoding="utf-8").strip())
        self.assertEqual(rec["reason_code"], "plan_artifact_gate")

    def test_powershell_git_add_with_herestring_comment_does_not_false_trigger_stop(self) -> None:
        ps_commit_cmd = (
            "git add -- 'src/feature.ts' 'docs/plans/dictation-punctuation-modes.json' "
            "'docs/plans/dictation-punctuation-modes.md'\n"
            "$patch = @'\n"
            "diff --git a/docs/INDEX.md b/docs/INDEX.md\n"
            "--- a/docs/INDEX.md\n"
            "+++ b/docs/INDEX.md\n"
            "@@ -10,2 +10,3 @@\n"
            "+| dictation-punctuation-modes | docs/plans/dictation-punctuation-modes.md |\n"
            "+<!-- docs-harness:plans-index:end -->\n"
            "'@\n"
            "$patch | git apply --cached 2>&1"
        )
        w, written, read_only = extract_shell_plan_writes(ps_commit_cmd)
        self.assertFalse(w)
        self.assertEqual(written, [])
        self.assertEqual(read_only, [
            "docs/plans/dictation-punctuation-modes.json",
            "docs/plans/dictation-punctuation-modes.md",
        ])

        # Real PowerShell writes and variable-expanded redirects must still trigger.
        for write_cmd, expected in (
            ("Set-Content -Path 'docs/plans/ps-write.md' -Value '# Plan'", ["docs/plans/ps-write.md"]),
            ("Set-Content -Encoding utf8 'docs/plans/ps-pos.md' '# Plan'", ["docs/plans/ps-pos.md"]),
            ("@'\n# Plan\n'@ | Out-File -FilePath 'docs/plans/ps-out.md' -Encoding utf8", ["docs/plans/ps-out.md"]),
            ("$out = 'docs/plans/ps-var.md'; echo '# Plan' > $out", ["docs/plans/ps-var.md"]),
            (
                "$py = 'C:\\Users\\dev\\python.exe'; & $py -c \"from pathlib import Path; "
                "Path('docs/plans/ps-py.md').write_text('# v2')\"",
                ["docs/plans/ps-py.md"],
            ),
            (
                "pwsh -NoProfile -Command \"Set-Content -LiteralPath 'docs/plans/ps-wrap.md' -Value 'ok'\"",
                ["docs/plans/ps-wrap.md"],
            ),
        ):
            with self.subTest(write_cmd=write_cmd):
                self.assertEqual(extract_shell_plan_writes(write_cmd), (True, expected, []))

        # Stop hook end-to-end: pure git commit turn with here-string HTML comment must pass.
        for name in ("dictation-punctuation-modes.json", "dictation-punctuation-modes.md"):
            p = self.repo / "docs" / "plans" / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("# existing plan\n", encoding="utf-8")
        tpath = self.tmp_dir / "agy_ps_git_add.jsonl"
        entries = [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n提交代码，拉起本地联调\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "run_command", "args": {"CommandLine": json.dumps(ps_commit_cmd)}},
                {"name": "write_file", "args": {"Path": json.dumps(str(self.repo / ".docs-harness/inputs/commit-note.json"))}},
            ]},
            {"type": "PLANNER_RESPONSE", "content": "已提交代码并完成本地联调启动准备。"},
        ]
        tpath.write_text("\n".join(json.dumps(item, ensure_ascii=False) for item in entries) + "\n", encoding="utf-8")
        diag = self.tmp_dir / "agy_ps_git_add_stop.jsonl"
        res = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-agy-git-add",
                "cwd": str(self.repo),
                "transcriptPath": str(tpath),
                "lastUserInput": "提交代码，拉起本地联调",
            },
            guard_cache_path=self.guard,
            attestation_path=self.attest,
            diag_log_path=diag,
        )
        self.assertEqual(res, {})
        rec = json.loads(diag.read_text(encoding="utf-8").strip())
        self.assertEqual(rec["reason_code"], "no_trigger")


if __name__ == "__main__":
    unittest.main()
