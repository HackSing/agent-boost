"""收尾报告字段校验（report check）。"""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness_test_base import HarnessTestBase


class ReportCheckTest(HarnessTestBase):
    def write_report(self, text: str, name: str = "2026-10-22-check.md") -> str:
        path = self.project / ".docs-harness" / "reports" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path.relative_to(self.project).as_posix()

    def test_complete_report_passes(self) -> None:
        relative = self.write_report(
            "## 改动路径\n`src/a.py`\n\n## 验证\n"
            "`python -m unittest tests.test_a`；退出码 0；验证层级：focused_test\n\n"
            "## 未覆盖\n无\n"
        )
        payload = self.run_cli(
            "report", "check", "--target", str(self.project), "--path", relative
        )
        self.assertEqual(payload["status"], "passed")
        self.assertEqual(payload["missing"], [])
        self.assertEqual(payload["report_ref"], relative)

    def test_missing_fields_fail_with_labels(self) -> None:
        relative = self.write_report(
            "## 改动路径\n`src/a.py`\n\n## 验证\n已人工检查\n",
            "2026-10-22-partial.md",
        )
        payload = self.run_cli(
            "report", "check", "--target", str(self.project),
            "--path", relative, expected=1,
        )
        self.assertEqual(payload["status"], "failed")
        self.assertIn("验证命令", payload["missing"])
        self.assertIn("退出结果", payload["missing"])
        self.assertIn("验证层级（验收层）", payload["missing"])
        self.assertIn("未覆盖项", payload["missing"])
        self.assertIn("next_action", payload)

    def test_exit_evidence_accepts_common_phrasings(self) -> None:
        cases = (
            "退出码 0",
            "退出 0",
            "exit=0",
            "退出码 `0`",
            "退出码：`0`",
            "退出码: `0`",
            "**退出码**: 0",
            "**退出码**：`0`",
            "exit 0",
            "exit `0`",
        )
        for index, wording in enumerate(cases):
            with self.subTest(wording=wording):
                relative = self.write_report(
                    f"## 改动路径\n`src/a.py`\n## 验证\n`python -m unittest`；{wording}\n"
                    "验证层级：focused_test\n## 未覆盖\n无\n",
                    f"2026-10-22-exit-{index}.md",
                )
                payload = self.run_cli(
                    "report", "check", "--target", str(self.project), "--path", relative
                )
                self.assertEqual(payload["status"], "passed", payload)

    def test_command_field_accepts_versioned_python(self) -> None:
        for command in ("python3 -m unittest", "python3.12 -m unittest"):
            with self.subTest(command=command):
                relative = self.write_report(
                    f"## 改动路径\n`src/a.py`\n## 验证\n`{command}`；退出码 0\n"
                    "验证层级：focused_test\n## 未覆盖\n无\n",
                    f"2026-10-23-{command.split()[0]}.md",
                )
                payload = self.run_cli(
                    "report", "check", "--target", str(self.project), "--path", relative
                )
                self.assertEqual(payload["status"], "passed", payload)

    def test_missing_report_is_a_structured_error(self) -> None:
        payload = self.run_cli(
            "report", "check", "--target", str(self.project),
            "--path", ".docs-harness/reports/missing.md", expected=2,
        )
        self.assertEqual(payload["code"], "report_missing")

    def _init_git_and_harness(self) -> None:
        subprocess.run(["git", "init"], cwd=str(self.project), capture_output=True, check=True)
        self.run_cli("project", "init", "--target", str(self.project), "--apply", "--host", "skip", expected=3)

    def test_report_init_prefills_git_and_packet_and_rejects_unfilled_check(self) -> None:
        self._init_git_and_harness()
        (self.project / "src").mkdir(exist_ok=True)
        (self.project / "src/feature.py").write_text("VALUE = 1\n", encoding="utf-8")
        pkt_path = self.project / ".docs-harness/runtime/demo/packet.json"
        pkt_path.parent.mkdir(parents=True, exist_ok=True)
        pkt_path.write_text(
            '{"surface": "mobile_ui", "risk": "simple", '
            '"ui": {"visual_review": {"verdict": "approved"}}, '
            '"uncovered": ["未在真机验证推送弹窗"]}',
            encoding="utf-8",
        )
        created = self.run_cli(
            "report", "init",
            "--target", str(self.project),
            "--task", "demo-closeout",
            "--packet", ".docs-harness/runtime/demo/packet.json",
        )
        self.assertEqual(created["status"], "created")
        self.assertIn("src/feature.py", created["changed_files"])
        self.assertEqual(created["packet_ref"], ".docs-harness/runtime/demo/packet.json")
        body = (self.project / created["report_ref"]).read_text(encoding="utf-8")
        self.assertIn("`src/feature.py`", body)
        self.assertIn("approved", body)
        self.assertIn("未在真机验证推送弹窗", body)

        # 未补填命令与退出码的骨架必须被 report check 拒绝
        unfilled = self.run_cli(
            "report", "check",
            "--target", str(self.project),
            "--path", created["report_ref"],
            expected=1,
        )
        self.assertEqual(unfilled["status"], "failed")
        self.assertIn("验证命令", unfilled["missing"])
        self.assertIn("退出结果", unfilled["missing"])

        # 无 --force 时拒绝覆盖已有报告，传 --force 允许覆盖
        dup = self.run_cli(
            "report", "init",
            "--target", str(self.project),
            "--task", "demo-closeout",
            expected=2,
        )
        self.assertEqual(dup["code"], "report_exists")
        forced = self.run_cli(
            "report", "init",
            "--target", str(self.project),
            "--task", "demo-closeout",
            "--force",
        )
        self.assertEqual(forced["status"], "created")

    def test_report_closeout_combines_report_runtime_assets_and_git_status(self) -> None:
        self._init_git_and_harness()
        (self.project / "src").mkdir(exist_ok=True)
        (self.project / "src/demo.py").write_text("X = 1\n", encoding="utf-8")
        good_report = self.write_report(
            "## 改动路径\n- `src/demo.py`\n\n## 验证命令与退出码\n"
            "- `python -m unittest` -> 退出码 0\n\n## 验证层级\n- focused_test\n\n## 未覆盖项\n- 无\n",
            "2026-12-08-good.md",
        )
        ok = self.run_cli(
            "report", "closeout",
            "--target", str(self.project),
            "--path", good_report,
        )
        self.assertEqual(ok["status"], "passed", ok)
        self.assertEqual(ok["failed_checks"], [])
        self.assertEqual(ok["checks"]["report"]["status"], "passed")
        self.assertEqual(ok["checks"]["assets"]["status"], "passed")
        self.assertIsInstance(ok["checks"]["assets"]["related_warnings"], list)
        self.assertIsInstance(ok["checks"]["assets"]["warnings_preview"], list)
        self.assertTrue(any("src/demo.py" in line for line in ok["git_status"]))

        # 缺失必填字段的报告在 closeout 中汇总为 failed
        bad_report = self.write_report("## 改动路径\n- `src/demo.py`\n", "2026-12-08-bad.md")
        fail = self.run_cli(
            "report", "closeout",
            "--target", str(self.project),
            "--path", bad_report,
            expected=1,
        )
        self.assertEqual(fail["status"], "failed")
        self.assertIn("report", fail["failed_checks"])

        # 联动非法 --packet 时在 closeout 中汇总为 runtime 失败
        bad_pkt = self.project / ".docs-harness/runtime/bad/packet.json"
        bad_pkt.parent.mkdir(parents=True, exist_ok=True)
        bad_pkt.write_text('{"schema_version": "bad"}', encoding="utf-8")
        rt_fail = self.run_cli(
            "report", "closeout",
            "--target", str(self.project),
            "--path", good_report,
            "--packet", ".docs-harness/runtime/bad/packet.json",
            expected=1,
        )
        self.assertEqual(rt_fail["status"], "failed")
        self.assertIn("runtime", rt_fail["failed_checks"])

        # 传不存在的 --packet 返回结构化错误
        missing_pkt = self.run_cli(
            "report", "closeout",
            "--target", str(self.project),
            "--path", good_report,
            "--packet", ".docs-harness/runtime/missing/packet.json",
            expected=2,
        )
        self.assertEqual(missing_pkt["code"], "runtime_packet_missing")

        # cli_support 拒绝不匹配的 flag
        bad_flag = self.run_cli(
            "report", "init",
            "--target", str(self.project),
            "--task", "bad-flag",
            "--strict",
            expected=2,
        )
        self.assertEqual(bad_flag["code"], "unsupported_flag")

    def test_report_closeout_filters_related_warnings_and_excludes_unrelated(self) -> None:
        self._init_git_and_harness()
        (self.project / "src").mkdir(exist_ok=True)
        (self.project / "src/alpha.py").write_text("A = 1\n", encoding="utf-8")
        report_rel = self.write_report(
            "## 改动路径\n- `src/alpha.py`\n\n## 验证命令与退出码\n"
            "- `python -m unittest` -> 退出码 0\n\n## 验证层级\n- focused_test\n\n## 未覆盖项\n- 无\n",
            "2026-12-09-alpha-task.md",
        )
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
        from report_check import run_closeout_check  # noqa: E402

        fake_warnings = [
            "WARN: Structure: src/alpha.py 超过 600 行",
            "WARN: docs/plans/alpha-task.json: 关联 Acceptance 已全部结项，Plan 仍未 settle",
            "WARN: docs/plans/legacy-unrelated.json: 冻结超过 90 天仍未 settle",
            "WARN: Structure: src/other_old_module.py 超过 600 行",
        ]
        res = run_closeout_check(
            self.project,
            self.project / report_rel,
            assets_checker=lambda _t, _f, _s: {
                "status": "passed",
                "failures": [],
                "warnings": fake_warnings,
                "warning_summary": {"total": len(fake_warnings), "actionable": len(fake_warnings)},
                "summary": "assets-check passed：违规 0 条、警告 4 条",
            },
        )
        assets = res["checks"]["assets"]
        self.assertEqual(assets["related_warnings"], fake_warnings[:2])
        self.assertEqual(len(assets["warnings_preview"]), 4)

    def test_managed_v2_skeleton_rejects_unfilled_placeholders_and_allows_generic_angles(self) -> None:
        self._init_git_and_harness()
        (self.project / "src").mkdir(exist_ok=True)
        (self.project / "src/start.py").write_text("START = True\n", encoding="utf-8")
        created = self.run_cli("report", "init", "--target", str(self.project), "--task", "half-filled")
        report_file = self.project / created["report_ref"]
        body = report_file.read_text(encoding="utf-8")
        # 仅补齐命令与退出码，保留验证层级、未覆盖项与自查占位符，必须被拦截
        half_filled = body.replace(
            "<填写实际执行的验证命令与退出码，例如：执行命令 -> 退出码 N>",
            "`pytest -q` -> 退出码 0",
        )
        report_file.write_text(half_filled, encoding="utf-8")
        rejected = self.run_cli(
            "report", "check", "--target", str(self.project), "--path", created["report_ref"], expected=1,
        )
        self.assertEqual(rejected["status"], "failed")
        self.assertIn("验证层级", rejected.get("unfilled_placeholders", []))
        self.assertIn("未覆盖项", rejected.get("unfilled_placeholders", []))

        # 全部替换占位符且包含合法尖括号（HTML/泛型）后必须通过，且 report_fields 保持 5 项口径
        completed = (
            "<!-- docs-harness:report-skeleton/v2 -->\n"
            "# 收尾记录：half-filled\n\n"
            "## 改动路径\n- `src/start.py`\n\n"
            "## 验证命令与退出码\n- `pytest -q` -> 退出码 0（渲染 `<div>OK</div>` 与 `Result<T>` 正常）\n\n"
            "## 验证层级\n- focused_test\n\n"
            "## 未覆盖项\n- 无\n\n"
            "## 编码质量与复用自查\n"
            "- **是否引入重复逻辑及依据**：否，复用既有校验模块\n"
            "- **新增抽象各自的职责**：无\n"
        )
        report_file.write_text(completed, encoding="utf-8")
        passed = self.run_cli(
            "report", "check", "--target", str(self.project), "--path", created["report_ref"],
        )
        self.assertEqual(passed["status"], "passed", passed)
        self.assertEqual(set(passed["found"].keys()), {"path", "command", "exit", "layer", "uncovered"})

        # 同一报告追加未填完整的新段时，旧段不能替新段通过
        appended = completed + "\n" + body
        report_file.write_text(appended, encoding="utf-8")
        appended_fail = self.run_cli(
            "report", "check", "--target", str(self.project), "--path", created["report_ref"], expected=1,
        )
        self.assertEqual(appended_fail["status"], "failed")


if __name__ == "__main__":
    unittest.main()
