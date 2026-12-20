"""Exercise paths as seen by Git from a package inside another repository."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import harness
import asset_checks
import report_check
import visual_review
import structure_check
from script_hygiene import check_script_line_endings


class NestedGitTest(unittest.TestCase):
    def test_scope_and_index_modes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            target = root / "packages" / "docs"
            hooks = target / "scripts/githooks"
            hooks.mkdir(parents=True)
            packet = target / "docs/runtime-verification/run/packet.json"
            packet.parent.mkdir(parents=True)
            packet.write_text("{}")
            (hooks / "pre-commit").write_text("exit 0\n")
            (target / "sample.sh").write_bytes(b"echo ok\n")
            (root / "other.sh").write_bytes(b"first\r\nsecond\n")
            for folder in (root, target):
                (folder / "source.py").write_text(f"# {folder.name}\n")

            def git(*args):
                subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)

            git("init")
            git("add", ".")
            git("update-index", "--chmod=-x", "packages/docs/scripts/githooks/pre-commit")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "commit", "-m", "base")
            (target / "source.py").write_text("# changed\n")
            (root / "other.py").write_text("# sibling\n")
            git("add", "other.py")
            self.assertEqual(structure_check._changed_code_files(target), {"source.py": "M"})
            self.assertEqual(structure_check._read_head(target, "source.py"), "# docs\n")
            self.assertEqual(check_script_line_endings(target)["checked"], 1)
            findings = []
            harness.check_githook_health(target, findings)
            self.assertIn("githook_index_mode", [item["code"] for item in findings])
            self.assertTrue(visual_review.is_untouched_committed_packet(target, packet))
            packet.write_text('{"changed": true}')
            self.assertFalse(visual_review.is_untouched_committed_packet(target, packet))
            self.assertEqual(asset_checks._changed_runtime_tasks(target), {"run"})
            git("config", "status.relativePaths", "false")
            paths = report_check._extract_changed_paths(report_check._git_status_lines(target))
            self.assertCountEqual(paths, ["source.py", "docs/runtime-verification/run/packet.json"])
