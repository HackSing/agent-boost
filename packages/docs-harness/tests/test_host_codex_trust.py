"""在临时用户目录验证 Codex Stop 信任更新与第三方钩子共存。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from host_hook_targets import CODEX_PRE_TOOL_MATCHER, _simple_config, codex_command_hook_hash  # noqa: E402
from host_hooks import HostHookError, canonical_delivery_gate_script_path, canonical_hook_script_path, install_host_hook  # noqa: E402


class CodexTrustTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)

    def test_codex_trust_hash_matches_reference_and_preserves_existing_stop_hooks(self) -> None:
        self.assertEqual(
            codex_command_hook_hash("stop", "C:/Users/alice/.orca/agent-hooks/codex-hook.cmd", timeout=10),
            "sha256:019f6573daf35540c223c4986df73551099f423a991343fdff22b27b07f9aee4",
        )
        (self.home / ".codex").mkdir(parents=True)
        (self.home / ".codex" / "hooks.json").write_text(
            json.dumps({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "orca-stop.cmd", "timeout": 10}]}]}}),
            encoding="utf-8",
        )
        (self.home / ".codex" / "config.toml").write_text(
            "[mcp_servers.agent-fast]\ncommand = \"node\"\n",
            encoding="utf-8",
        )
        res = install_host_hook("codex", ROOT, home_dir=self.home, is_windows=True)
        self.assertEqual(res["status"], "configured")
        hooks_data = json.loads((self.home / ".codex" / "hooks.json").read_text(encoding="utf-8"))
        self.assertEqual(len(hooks_data["hooks"]["Stop"]), 2)
        self.assertEqual(hooks_data["hooks"]["Stop"][0]["hooks"][0]["command"], "orca-stop.cmd")
        toml_text = (self.home / ".codex" / "config.toml").read_text(encoding="utf-8")
        self.assertIn("[mcp_servers.agent-fast]", toml_text)
        self.assertIn(':stop:1:0"]', toml_text)
        self.assertEqual(install_host_hook("codex", ROOT, home_dir=self.home, is_windows=True)["changed"], [])

    def test_codex_mixed_group_stale_crlf_and_disabled(self) -> None:
        home = self.home / "O'Brien"
        cfg = home / ".codex"
        cfg.mkdir(parents=True)
        install_host_hook("codex", ROOT, home_dir=home)
        path = cfg / "hooks.json"
        data = json.loads(path.read_bytes())
        group = data["hooks"]["Stop"][0]
        ours = group["hooks"][0]
        ours.update(timeout=17, statusMessage="checking")
        group["hooks"].insert(0, {"type": "command", "command": "echo hi", "timeout": 10})
        path.write_text(json.dumps(data), encoding="utf-8")
        key = json.dumps(path.as_posix() + ":stop:0:1")
        digest = codex_command_hook_hash("stop", ours["command"], timeout=17, status_message="checking")
        toml = cfg / "config.toml"
        original = (f"[ hooks.state.{key} ] # keep\r\nenabled=true\r\ntrusted_hash='old' # mine\r\n"
                    f"  [other]\r\ntrusted_hash='{digest}'\r\n[[tail]]\r\nname='last'").encode()
        for enabled in (True, False):
            before = original if enabled else original.replace(b"=true", b"=false")
            toml.write_bytes(before)
            install_host_hook("codex", ROOT, home_dir=home)
            actual_bytes = toml.read_bytes()
            expected_prefix = before.replace(b"'old'", b"'" + digest.encode() + b"'") if enabled else before
            self.assertTrue(actual_bytes.startswith(expected_prefix))
            self.assertIn(b':pre_tool_use:0:0"]', actual_bytes)
            updated_data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(updated_data["hooks"]["Stop"], data["hooks"]["Stop"])
            self.assertEqual(len(updated_data["hooks"]["PreToolUse"]), 1)
            self.assertEqual(install_host_hook("codex", ROOT, home_dir=home)["changed"], [])

    def test_old_quoted_command_missing_hash_and_third_party_first(self) -> None:
        home = self.home / "old home"
        path = home / ".codex" / "hooks.json"
        path.parent.mkdir(parents=True)
        cmd = f'python3 "{canonical_hook_script_path(home).as_posix()}"'
        handler = {"type": "command", "command": cmd}
        data = {"hooks": {"Stop": [{"hooks": [handler]}], "SessionStart": []}}
        path.write_text(json.dumps(data))
        toml = path.with_name("config.toml")
        before = ("[hooks.state.'external']\ntrusted_hash='old'\n"
                  f"[hooks.state.'{path.as_posix()}:stop:0:0'] # stop\n"
                  "enabled=true\n[features]\nhooks=false\n")
        toml.write_text(before)
        install_host_hook("codex", ROOT, home_dir=home, is_windows=False)
        digest = codex_command_hook_hash("stop", cmd, timeout=600)
        toml_text = toml.read_text()
        self.assertTrue(toml_text.startswith(before.replace("# stop\n", f'# stop\ntrusted_hash = "{digest}"\n')))
        pre_cmd = f"python3 '{canonical_hook_script_path(home).as_posix()}'"
        pre_digest = codex_command_hook_hash("pre_tool_use", pre_cmd, timeout=10, matcher=CODEX_PRE_TOOL_MATCHER)
        self.assertIn(f':pre_tool_use:0:0"]', toml_text)
        self.assertIn(pre_digest, toml_text)
        updated = json.loads(path.read_text())
        self.assertEqual(updated["hooks"]["Stop"], data["hooks"]["Stop"])
        self.assertEqual(updated["hooks"]["PreToolUse"][0]["matcher"], CODEX_PRE_TOOL_MATCHER)
        self.assertTrue(canonical_delivery_gate_script_path(home).is_file())

    def test_codex_both_install_orders_preserve_external_state(self) -> None:
        for external_first in (False, True):
            home = self.home / str(external_first)
            cfg = home / ".codex"
            cfg.mkdir(parents=True)
            if not external_first:
                install_host_hook("codex", ROOT, home_dir=home)
            path = cfg / "hooks.json"
            data = json.loads(path.read_bytes()) if path.exists() else {"hooks": {}}
            data["hooks"]["SessionStart"] = [{"hooks": [{"type": "command", "command": "echo snapshot"}]}]
            path.write_text(json.dumps(data))
            toml = cfg / "config.toml"
            other = (f"[hooks.state.'{path.as_posix()}:session_start:0:0']\nenabled=false\n"
                     "trusted_hash='external'\n[mcp_servers.agent-fast]\ncommand='node'\n")
            with toml.open("ab") as out:
                out.write(other.encode())
            install_host_hook("codex", ROOT, home_dir=home)
            self.assertEqual(install_host_hook("codex", ROOT, home_dir=home)["changed"], [])
            self.assertIn(other, toml.read_bytes().decode())
            self.assertEqual(json.loads(path.read_text())["hooks"]["SessionStart"], data["hooks"]["SessionStart"])

    def test_codex_invalid_never_writes(self) -> None:
        cfg = self.home / ".codex"
        cfg.mkdir()
        path, toml = cfg / "hooks.json", cfg / "config.toml"
        for raw, config in [
            ('{"hooks":{},"hooks":{}}', ""), ('{"hooks":{"Stop":null}}', ""),
            ('{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo plan_root_cause_hook.py"}]}]}}', ""),
            ("{}", "[bad"), ("{}", "[hooks.state.x]\nenabled=false\n[hooks.state.x]"),
        ]:
            path.write_text(raw)
            toml.write_text(config)
            with self.assertRaises(HostHookError):
                install_host_hook("codex", ROOT, home_dir=self.home)
            self.assertEqual((path.read_text(), toml.read_text()), (raw, config))
            self.assertFalse(canonical_hook_script_path(self.home).exists())

    def test_simple_toml_limits(self) -> None:
        sample = "[settings.'a.b']\nname = 'a#b' # keep\ncount = 2\nenabled = false\n"
        self.assertEqual(_simple_config(sample), {"settings": {"a.b": {"name": "a#b", "count": 2, "enabled": False}}})
        for invalid in ("[x]\n[x]", "x=1\n'x'=1", "x=true\n[x.y]", "[[x]]\n[x.y]", "x=[1,2]",
                        'x="""text"""', "x=01", "x=1\rx=2", "[x]\nkey=1\n[ x.key ]"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                _simple_config(invalid)

    def test_codex_rejection_precedes_all_install_and_usage_writes(self) -> None:
        project = self.home / "target"
        project.mkdir()
        cfg = self.home / ".codex"
        cfg.mkdir()
        (cfg / "hooks.json").write_text('{"hooks":{}}')
        (cfg / "config.toml").write_text("x=[1,2]" if sys.version_info < (3, 11) else "[bad")
        env = dict(os.environ, HOME=str(self.home), DOCS_HARNESS_HOST_HOME=str(self.home),
                   CODEX_HOME=str(cfg), PYTHONDONTWRITEBYTECODE="1" if sys.pycache_prefix else "")

        def snapshot():
            return {p.relative_to(self.home): p.read_bytes() if p.is_file() else None
                    for p in self.home.rglob("*")}

        for action in ("init", "upgrade"):
            script = (ROOT if action == "init" else project) / "scripts/harness.py"
            before = snapshot()
            cmd = [sys.executable, str(script), "project", action, "--target", str(project), "--apply", "--json"]
            rejected = subprocess.run(cmd + ["--host", "codex"], env=env, capture_output=True)
            self.assertEqual(rejected.returncode, 2, rejected.stdout)
            payload = json.loads(rejected.stdout)
            self.assertEqual(payload["code"], "host_preflight_failed")
            if sys.version_info < (3, 11):
                self.assertIn("--host skip", payload["message"])
            self.assertEqual(snapshot(), before)
            if action == "init":
                installed = subprocess.run(cmd, env=env, capture_output=True)
                self.assertEqual(installed.returncode, 0, installed.stdout)
