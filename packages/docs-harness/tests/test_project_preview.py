"""已安装项目的预览必须保持整棵目录不变，包括被 Git 忽略的用量日志。"""

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness_test_base import HarnessTestBase, ROOT

sys.path.insert(0, str(ROOT / "scripts"))

import usage_log


class ProjectPreviewTest(HarnessTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.run_cli("project", "init", "--target", str(self.project), "--apply")

    def test_project_previews_leave_entire_install_unchanged(self) -> None:
        self.assertTrue(usage_log.is_enabled(self.project))
        usage_dir = self.project / usage_log.USAGE_DIR_RELATIVE
        for existing in (True, False):
            if not existing:
                shutil.rmtree(usage_dir)
            before = self.snapshot_project(include_usage=True)
            for action, flags, error in (
                ("init", (), None),
                ("upgrade", (), None),
                ("upgrade", ("--host", "skip"), None),
                ("uninstall", ("--purge-runtime",), None),
                ("upgrade", ("--source", str(self.project / "missing")), "invalid_source"),
                ("uninstall", ("--source", str(ROOT)), "unsupported_flag"),
            ):
                with self.subTest(existing=existing, action=action, flags=flags):
                    result = self.run_installed("project", action, *flags, expected=2 if error else 0)
                    if error:
                        self.assertEqual(result["code"], error)
                    else:
                        self.assertEqual(result["mode"], "preview")
                    self.assertEqual(before, self.snapshot_project(include_usage=True))

    def test_project_upgrade_apply_and_diff_still_record(self) -> None:
        self.run_installed("project", "upgrade", "--host", "skip", "--apply")
        self.run_installed("project", "diff")
        events = usage_log.read_events(self.project, 1)
        self.assertEqual([event["action"] for event in events], ["init", "upgrade", "diff"])
