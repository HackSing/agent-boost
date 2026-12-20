"""Offline, packaged CLI regression tests. Run from the merged repository."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

PACKAGES = Path(__file__).resolve().parents[1] / "packages"
FAST = "agent-fast"
DOCS = "docs-harness"


def read(path):
    return json.loads(path.read_text())


def snapshot(root):
    return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*")
            if p.is_file() and ".git" not in p.parts}


def seed_cache(lock, cache):
    # Copy only lockfile-addressed blobs. npm ci verifies their integrity.
    source = Path(os.getenv("COEXIST_CACHE", Path.home() / ".npm"))
    for item in read(lock)["packages"].values():
        if "integrity" not in item:
            continue
        algo, encoded = item["integrity"].split("-", 1)
        digest = base64.b64decode(encoded).hex()
        rel = Path("_cacache/content-v2", algo, digest[:2], digest[2:4], digest[4:])
        if (source / rel).is_file():
            (cache / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / rel, cache / rel)


def invoke(home, cwd, *args, expected=0, refuse=False):
    env = dict(HOME=home, CODEX_HOME=home / ".codex", TMPDIR=ROOT,
               PATH=f"{ROOT}/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE="1",
               AGENT_FAST_CODEX_BIN=ROOT / "bin/fake-codex.mjs",
               DOCS_HARNESS_SKIP_HOST_PLUGINS="1",
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="core.hooksPath",
               GIT_CONFIG_VALUE_0=os.devnull, GIT_ALLOW_PROTOCOL="file",
               GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.invalid",
               GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.invalid",
               npm_config_userconfig=ROOT / "empty-user", npm_config_globalconfig=ROOT / "empty-global",
               npm_config_cache=ROOT / "cache", npm_config_offline="true",
               npm_config_update_notifier="false", npm_config_audit="false",
               npm_config_fund="false", npm_config_registry="https://registry.invalid/")
    result = subprocess.run(args, env=env, cwd=cwd, text=True, capture_output=True,
                            stdin=subprocess.DEVNULL, timeout=90)
    if refuse:
        if result.returncode <= 0:
            raise AssertionError(f"{args} expected refusal, got {result.returncode}")
        return result.stderr + result.stdout
    if result.returncode != expected:
        raise AssertionError(f"{args} exited {result.returncode}\n"
                             f"{result.stderr[-1000:]}\n{result.stdout[:1200]}")
    return result.stdout


def setUpModule():
    global ROOT, CLI, CONTROLLER
    if os.name != "posix":
        raise unittest.SkipTest("Only the POSIX fixture isolates host discovery")
    if not __debug__:
        raise RuntimeError("Disable Python optimization to run setup assertions")
    tmp = tempfile.TemporaryDirectory(prefix="coexist-")
    unittest.addModuleCleanup(tmp.cleanup)
    ROOT = Path(tmp.name).resolve()
    home = ROOT / "build-home"
    home.mkdir()
    tools = ROOT / "bin"
    tools.mkdir()
    for name in ("node", "npm", "git", "python3"):
        (tools / name).symlink_to(sys.executable if name == "python3" else shutil.which(name))
    for name in (FAST, DOCS):
        src = ROOT / name
        shutil.copytree(PACKAGES / name, src, symlinks=True,
                        ignore=shutil.ignore_patterns(".git", "node_modules", "dist", "__pycache__", ".npmrc"))
        if name == FAST:
            seed_cache(src / "package-lock.json", ROOT / "cache")
            invoke(home, src, "npm", "ci", "--ignore-scripts")
            invoke(home, src, "node", "--input-type=module", "-e",
                   'import {writeFakeCodexExecutable} from "./test/fake-codex.mjs";'
                   'writeFakeCodexExecutable("../bin")')
            assert (tools / "fake-codex.mjs").is_file()
        manifest = read(src / "package.json")
        dest = ROOT / f"installed-{name}"
        dest.mkdir()
        (dest / "package.json").write_text('{"private":true}')
        invoke(home, src, "npm", "pack", "--pack-destination", dest)
        shutil.rmtree(src)
        invoke(home, dest, "npm", "install", next(dest.glob("*.tgz")))
        installed = dest / "node_modules" / name
        assert read(installed / "package.json")["version"] == manifest["version"]
        if name == FAST:
            CLI = dest / "node_modules/.bin/agent-fast"
            assert invoke(home, dest, CLI, "--version").strip() == manifest["version"]
            plan = json.loads(invoke(home, dest, CLI, "install", "--targets", "claude",
                                     "--dry-run", "--json"))
            assert plan["dryRun"] and plan["outcomes"][0]["status"] == "dry-run"
        else:
            CONTROLLER = installed / "scripts/harness.py"
            invoke(home, dest, "python3", CONTROLLER, "project", "--help")
    assert not snapshot(home), snapshot(home).keys()
    seed = ROOT / "seed"
    seed.mkdir()
    invoke(home, seed, "git", "init", "-q")
    init = json.loads(invoke(home, seed, "python3", CONTROLLER, "project", "init",
                             "--target", seed, "--apply", "--json", expected=3))
    assert init["status"] == "needs_delivery" and init["delivery_status"] == "pending_commit"
    assert not init["source_is_target"] and not snapshot(home)
    invoke(home, seed, "git", "add", ".")
    invoke(home, seed, "git", "commit", "-qm", "seed")


class Coexist(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(dir=ROOT))
        self.home = self.base / "home"
        self.home.mkdir()
        self.repo = self.base / "clone"
        invoke(self.home, self.base, "git", "clone", "--no-local", ROOT / "seed", self.repo)

    def docs(self, op="upgrade", host=None, **opts):
        return invoke(self.home, self.repo, "python3", CONTROLLER, "project", op,
                      "--target", self.repo, "--apply", "--json",
                      *(["--host", host] if host else []), **opts)

    def configure(self, host):
        self.host = host
        self.folder = self.home / ("." + host)
        self.folder.mkdir()
        self.hooks = self.folder / ("settings.json" if host == "claude" else "hooks.json")
        self.toml = self.folder / "config.toml"
        self.rules = self.folder / ("CLAUDE.md" if host == "claude" else "AGENTS.md")
        self.rules.write_text("Keep my instructions\n")
        self.original = {event: [{"hooks": [{"type": "command", "command": cmd}]}]
                         for event, cmd in (("SessionStart", "orca-start"), ("Stop", "third-party"))}
        self.hooks.write_text(json.dumps({"hooks": self.original, "env": {"KEEP": "yes"}}))
        if host == "codex":
            self.toml.write_text(f"[hooks.state.'{self.hooks}:session_start:0:0']\nenabled = false\n"
                                 "[mcp_servers.other]\ncommand = 'third-party'\n")
        else:
            (self.home / ".claude.json").write_text('{"mcpServers":{"other":{"command":"third-party"}}}')

    def fast(self, op="install", **opts):
        return invoke(self.home, self.repo, CLI, op, "--targets", self.host, "--json", **opts)

    def explicit(self, **opts):
        return self.docs(host="claude-code" if self.host == "claude" else "codex", **opts)

    def check_host(self, installed):
        data = read(self.hooks)
        self.assertEqual(data["env"], {"KEEP": "yes"})
        hooks = data["hooks"]
        for event, original in self.original.items():
            self.assertEqual(hooks[event][:1], original)
        self.assertEqual(len(hooks["Stop"]), 2)
        stop = hooks["Stop"][1]["hooks"]
        self.assertEqual(len(stop), 1)
        self.assertEqual(len(hooks["PreToolUse"]), 1)
        script = self.home / ".docs-harness/hooks/plan_root_cause_hook.py"
        gate_script = self.home / ".docs-harness/hooks/plan_delivery_gate.py"
        self.assertTrue(script.is_file())
        self.assertTrue(gate_script.is_file())
        self.assertIn(str(script), stop[0]["command"])
        self.assertIn(str(script), hooks["PreToolUse"][0]["hooks"][0]["command"])
        self.assertEqual(len(hooks["SessionStart"]), 1 + installed)
        if installed:
            entries = hooks["SessionStart"][1]["hooks"]
            self.assertEqual(len(entries), 1)
            bridge = CLI.resolve().with_name("hook-bridge.mjs")
            self.assertTrue(bridge.is_file())
            self.assertIn(str(bridge), entries[0]["command"])
        if self.host == "codex":
            cfg = tomllib.loads(self.toml.read_text())
            states = cfg["hooks"]["state"]
            self.assertIs(states[f"{self.hooks}:session_start:0:0"]["enabled"], False)
            self.assertTrue(states[f"{self.hooks}:stop:1:0"]["trusted_hash"])
            self.assertTrue(states[f"{self.hooks}:pre_tool_use:0:0"]["trusted_hash"])
            key = f"{self.hooks}:session_start:1:0"
            self.assertEqual(key in states, installed)
            if installed:
                self.assertTrue(states[key]["trusted_hash"])
            servers = cfg["mcp_servers"]
        else:
            servers = read(self.home / ".claude.json")["mcpServers"]
        self.assertEqual(servers["other"], {"command": "third-party"})
        self.assertEqual("agent-fast" in servers, installed)
        if installed:
            server = CLI.resolve().with_name("mcp-server.mjs")
            self.assertTrue(server.is_file())
            self.assertEqual(servers["agent-fast"]["args"][0], str(server))
        rules = self.rules.read_text()
        self.assertIn("Keep my instructions", rules)
        self.assertEqual("agent-fast" in rules, installed)

    def coexist(self, host, fast_first):
        self.configure(host)
        (self.home / "notes").write_bytes(b"user data\r\n")
        (self.folder / "personal.txt").write_text("keep")
        initial = snapshot(self.home)
        actions = [self.fast, self.explicit] if fast_first else [self.explicit, self.fast]
        for action in actions:
            action()
        self.check_host(True)
        for action in actions:
            action()
            self.check_host(True)
        before = snapshot(self.home)
        self.docs()
        self.assertEqual(before, snapshot(self.home))
        expected_hooks = read(self.hooks)
        expected_hooks["hooks"]["SessionStart"] = self.original["SessionStart"]
        config = self.toml if host == "codex" else self.home / ".claude.json"
        if host == "codex":
            expected_config = tomllib.loads(config.read_text())
            del expected_config["hooks"]["state"][f"{self.hooks}:session_start:1:0"]
            del expected_config["mcp_servers"]["agent-fast"]
        else:
            expected_config = read(config)
            del expected_config["mcpServers"]["agent-fast"]

        self.fast("uninstall")
        self.check_host(False)
        self.assertEqual(read(self.hooks), expected_hooks)
        actual_config = tomllib.loads(config.read_text()) if host == "codex" else read(config)
        self.assertEqual(actual_config, expected_config)
        # Only the two structured files may be reformatted. Compare all other bytes.
        for script in (".docs-harness/hooks/plan_root_cause_hook.py", ".docs-harness/hooks/plan_delivery_gate.py"):
            initial[script] = before[script]
            self.assertEqual(before[script], (CONTROLLER.parent / Path(script).name).read_bytes())
        actual = snapshot(self.home)
        for path in (self.hooks, config):
            key = str(path.relative_to(self.home))
            del initial[key], actual[key]
        self.assertEqual(actual, initial)

    def test_codex_fast_first(self):
        self.coexist("codex", True)

    def test_codex_docs_first(self):
        self.coexist("codex", False)

    def test_claude_fast_first(self):
        self.coexist("claude", True)

    def test_claude_docs_first(self):
        self.coexist("claude", False)

    def test_disabled_codex_session_start(self):
        self.configure("codex")
        self.fast()
        key = f"{self.hooks}:session_start:1:0"
        self.toml.write_text(self.toml.read_text().replace("enabled = true", "enabled = false"))
        for action in (self.explicit, self.fast):
            action()
            self.assertIs(tomllib.loads(self.toml.read_text())["hooks"]["state"][key]["enabled"],
                          False, action.__name__)

    def corrupt(self, host, toml=False):
        for action in (self.explicit, self.fast):
            with self.subTest(writer=action.__name__):
                self.home = self.base / action.__name__
                self.home.mkdir()
                self.configure(host)
                bad = self.toml if toml else self.hooks
                bad.write_text("[broken" if toml else "{broken")
                baseline = snapshot(self.home)
                with self.subTest(check="refusal"):
                    error = action(refuse=True)
                    self.assertRegex(error, r"(?i)host_preflight_failed|host_hook_invalid_config|invalid json|toml")
                after = snapshot(self.home)
                self.assertEqual([k for k in sorted(baseline.keys() | after.keys())
                                  if baseline.get(k) != after.get(k)], [])

    def test_invalid_codex_json(self):
        self.corrupt("codex")

    def test_invalid_claude_json(self):
        self.corrupt("claude")

    def test_invalid_codex_toml(self):
        self.corrupt("codex", toml=True)

    def test_disabled_codex_stop(self):
        self.configure("codex")
        key = f"{self.hooks}:stop:1:0"
        with self.toml.open("a") as f:
            f.write(f"[hooks.state.'{key}']\nenabled = false\n")
        for action in (self.explicit, self.fast, self.explicit, lambda: self.fast("uninstall")):
            action()
            self.assertIs(tomllib.loads(self.toml.read_text())["hooks"]["state"][key]["enabled"], False)
            self.assertEqual(len(read(self.hooks)["hooks"]["Stop"]), 2)

    def test_project(self):
        result = json.loads(invoke(self.home, self.repo, "python3", "scripts/harness.py",
                                   "project", "check", "--target", ".", "--json"))
        self.assertTrue(result["clone_ready"])
        local = json.loads(invoke(self.home, self.repo, "python3", "scripts/harness.py",
                                  "project", "upgrade", "--target", ".", "--json"))
        self.assertTrue(local["source_is_target"])
        template = self.repo / "plan-templates/levels/brief.json"
        saved = template.read_bytes()
        template.unlink()
        upgrade = json.loads(self.docs())
        self.assertFalse(upgrade["source_is_target"])
        self.assertEqual(template.read_bytes(), saved)
        self.assertEqual(snapshot(self.home), {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
