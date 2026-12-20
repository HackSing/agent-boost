"""宿主预检必须先于项目、共享脚本和所有宿主文件的写入。"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from harness_test_base import HarnessTestBase, ROOT
from host_hooks import HOME_OVERRIDE_ENV, HostHookError, canonical_hook_script_path, install_host_hook


def _file_snapshot(root: Path) -> dict[Path, bytes]:
    return {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}


class HostPreflightTest(HarnessTestBase):
    def setUp(self) -> None:
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)

        patcher = mock.patch.dict(os.environ, {HOME_OVERRIDE_ENV: str(self.home),
                                               "DOCS_HARNESS_SKIP_HOST_PLUGINS": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_version_rejections_leave_project_usage_and_host_untouched(self) -> None:
        self.run_cli("project", "init", "--target", str(self.project), "--host", "skip", "--apply")
        config = ".docs-harness/config.json"
        installed = json.loads((self.project / config).read_text(encoding="utf-8"))
        current = installed["version"]
        self.assertTrue(installed["usage_log"]["enabled"])
        source = Path(self.temp.name) / "source"
        shutil.copytree(self.project, source)
        marker = source / "VERSION"
        marker.write_text("2.46.4", encoding="utf-8")
        settings = self.home / ".claude/settings.json"
        settings.parent.mkdir()
        settings.write_bytes(b"{}")

        def rejected(code, previous, proposed, *flags, action="upgrade"):
            before = self.snapshot_project(include_usage=True)
            host = _file_snapshot(self.home)
            for apply in (False, True):
                args = ("project", action, "--target", str(self.project), "--host", "claude-code", *flags)
                if apply:
                    args += ("--apply",)
                expected = 2 if apply or code == "source_version_mismatch" else 0
                result = self.run_cli(*args, expected=expected)
                self.assertEqual(result["code"], code)
                self.assertEqual((result["from_version"], result["to_version"]), (previous, proposed))
                self.assertFalse(result["apply_completion_possible"])
                self.assertFalse(result["write_performed"])
                self.assertEqual(self.snapshot_project(include_usage=True), before)
                self.assertEqual(_file_snapshot(self.home), host)

        rejected("source_version_mismatch", current, "2.46.4", "--source", str(source))
        marker.write_text(current, encoding="utf-8")
        script = source / "scripts/harness.py"
        script.write_text(script.read_text(encoding="utf-8").replace(
            f'VERSION = "{current}"', 'VERSION = "2.46.4"'), encoding="utf-8")
        rejected("source_version_mismatch", current, "2.46.4", "--source", str(source))
        future = "99.0.0"
        self.write_json(config, {**installed, "version": future})
        for action in ("upgrade", "init"):
            rejected("project_version_downgrade", future, current, action=action)

    def test_rejected_install_creates_no_shared_script(self) -> None:
        cfg = self.home / ".claude/settings.json"
        cfg.parent.mkdir()
        cfg.write_bytes(b"{broken")
        with self.assertRaises(HostHookError):
            install_host_hook("claude-code", ROOT, home_dir=self.home)
        self.assertEqual(_file_snapshot(self.home), {cfg: b"{broken"})

    def test_invalid_config_preserves_existing_script_and_all_targets(self) -> None:
        for host, rel, content in (
            ("claude-code", ".claude/settings.json", b"{broken"),
            ("claude-code", ".claude/settings.json", b'{"hooks":{"Stop":{}}}'),
            ("qoder", ".qoder/settings.json", b'{"hooks":[]}'),
            ("antigravity", ".gemini/config/hooks.json", b"[]"),
            ("zcode", ".zcode/cli/config.json", b'{"hooks":{"events":[]}}'),
            ("deepseek-harness", ".dsh/cordis.patch.yml", bytes([255])),
        ):
            with self.subTest(host=host, content=content), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                script = canonical_hook_script_path(home)
                for path, payload in ((script, b"old script"), (home / rel, content),
                                      (home / ".qoder-cn/settings.json", b'{"other":1}')):
                    path.parent.mkdir(parents=True)
                    path.write_bytes(payload)
                before = _file_snapshot(home)
                with self.assertRaises(HostHookError) as ctx:
                    install_host_hook(host, ROOT, home_dir=home)
                self.assertEqual(ctx.exception.code, "host_hook_invalid_config")
                self.assertEqual(_file_snapshot(home), before)

    def test_claude_preflight_before_project_changes(self) -> None:
        cfg = self.home / ".claude/settings.json"
        cfg.parent.mkdir()
        cfg.write_bytes(b"{broken")
        for action in ("init", "upgrade"):
            args = ("project", action, "--target", str(self.project), "--apply")
            before = _file_snapshot(self.project)
            error = self.run_cli(*args, "--host", "claude-code", expected=2)
            self.assertIn("host_preflight_failed", json.dumps(error))
            self.assertEqual(_file_snapshot(self.project), before)
            self.assertEqual(cfg.read_bytes(), b"{broken")
            self.assertFalse(canonical_hook_script_path(self.home).exists())
            if action == "init":
                self.run_cli(*args)
                self.assertFalse(canonical_hook_script_path(self.home).exists())
        other = {"hooks": [{"type": "command", "command": "third-party"}]}
        cfg.write_text(json.dumps({"hooks": {"Stop": [other]}}), encoding="utf-8")
        self.run_cli(*args, "--host", "claude-code")
        stops = json.loads(cfg.read_text(encoding="utf-8"))["hooks"]["Stop"]
        self.assertEqual(stops[0], other)
        self.assertEqual(len(stops), 2)
        self.assertTrue(canonical_hook_script_path(self.home).is_file())
