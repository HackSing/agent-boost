"""Offline acceptance tests. Only synthetic repositories are written."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rehearse as tool


def inventory(root):
    def state(path):
        info = path.lstat()
        return (info.st_mode, info.st_mtime_ns, path.readlink() if path.is_symlink()
                else path.read_bytes() if path.is_file() else None)
    return {path: state(path) for path in root.rglob("*")}


class Rehearsal(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.env = tool.environment(self.base)
        self.repo = self.base / "private consumer"
        self.repo.mkdir()
        self.git("init", "-q", "--template=")
        self.write("AGENTS.md", "private-prefix\n")
        self.write("CLAUDE.md", "private-bridge\n")
        self.write("docs/INDEX.md", "# private-index\n")
        self.write("app.ts", "const demo = 1\n")

    def git(self, *args):
        return tool.git(self.repo, self.env, *args).decode().strip()

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(text)
        return path

    def commit(self):
        self.git("add", "-f", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@invalid",
                 "commit", "-qm", "fixture")
        return self.git("rev-parse", "HEAD")

    def run_case(self, oid, error=None, source=None):
        before = inventory(self.repo)
        proc = subprocess.run([sys.executable, "-IBS", tool.__file__, source or self.repo, oid],
                              capture_output=True, text=True, env=self.env)
        after = inventory(self.repo)
        self.assertEqual({p.relative_to(self.repo) for p in before.keys() | after.keys()
                          if before.get(p) != after.get(p)}, set())
        self.assertEqual(proc.stderr, "")
        self.assertNotIn("private", proc.stdout)
        data = json.loads(proc.stdout)
        self.assertEqual(data.get("error"), error, data)
        self.assertEqual(proc.returncode, int(bool(error)))
        self.assertEqual(data["ok"], not error)
        self.assertFalse(data["remote_verified"])
        if "before" in data:
            self.assertTrue(data["rollback"])
        return data

    def test_source_cannot_be_distributed_into(self):
        package = self.repo / "packages/docs-harness"
        for name in ("SKILL.md", "evals/evals.json"):
            self.write("packages/docs-harness/" + name, (tool.SCRIPTS.parent / name).read_text())
        before = inventory(self.repo)
        for target in (self.repo, package):
            for action in ("init", "upgrade", "uninstall"):
                code, result = tool.controller(target, self.env, "project", action, "--apply")
                self.assertNotEqual(code, 0)
                self.assertEqual(result["code"], "source_protected")
        self.assertEqual(inventory(self.repo), before)

    def test_dirty_history(self):
        marker = self.base / "executed"
        self.write("sitecustomize.py", f"open({str(marker)!r},'w').close()")
        self.write("node_modules/typescript/index.js", f"require('fs').writeFileSync('{marker}','')")
        self.write(".gitattributes", "*.md filter=trap export-ignore\n")
        oid = self.commit()
        self.write("scripts/harness.py", "dirty staged")
        self.git("add", ".")
        self.write("AGENTS.md", "unstaged")
        self.write("untracked", "private")
        self.git("config", "filter.trap.clean", f"touch {marker}")
        self.write(".git/hooks/pre-commit", f"#!/bin/sh\ntouch {marker}\n").chmod(0o755)
        data = self.run_case(oid)
        self.assertEqual(data["status"], "needs_delivery")
        self.assertEqual(data["delivery"], "pending_commit")
        self.assertEqual(data["planned_files"], data["matched_files"])
        self.assertTrue(data["after"]["passed"])
        self.assertFalse(marker.exists())

    def test_installed(self):
        tool.upgrade(self.repo, self.env, True)
        self.assertEqual(self.run_case(self.commit())["planned_files"], 0)
        agents = self.repo / "AGENTS.md"
        self.write("AGENTS.md", agents.read_text().replace("managed-entry:start -->",
                   "managed-entry:start -->\nold") + "private-suffix\n")
        (self.repo / "plan-templates/levels/brief.json").unlink()
        self.assertEqual(self.run_case(self.commit())["matched_files"], 2)
        self.write("scripts/harness.py", "raise Exception('private')")
        self.run_case(self.commit(), "install_conflict")

    def test_logged_previews(self):
        code, data = tool.controller(self.repo, self.env, "project", "init", "--apply",
                                     "--host", "skip")
        self.assertEqual((code, data["status"]), (3, "needs_delivery"))
        config = json.loads((self.repo / tool.CONFIG).read_bytes())
        self.assertTrue(config["usage_log"]["enabled"])
        # Seed a real event through the unmodified trusted CLI.
        subprocess.run([sys.executable, "-IBS", tool.ROOT / "scripts/harness.py",
                        "project", "diff", "--target", self.repo, "--json"],
                       env=self.env, cwd=self.base, capture_output=True, check=True)
        logs = self.repo / ".docs-harness/usage"
        self.assertTrue(any(p.stat().st_size for p in logs.glob("*.jsonl")))
        before = inventory(self.repo)
        tool.upgrade(self.repo, self.env)
        code, data = tool.controller(self.repo, self.env, "project", "upgrade", "--host",
                                     "skip", "--source", str(self.base / "missing"))
        self.assertEqual((code, data["code"]), (2, "invalid_source"))
        after = inventory(self.repo)
        self.assertEqual({p.relative_to(self.repo) for p in before.keys() | after.keys()
                          if before.get(p) != after.get(p)}, set())

    def test_executable_upgrade(self):
        tool.upgrade(self.repo, self.env, True)
        script = self.write("scripts/harness.py", "raise RuntimeError('never run')\n")
        script.chmod(0o644)
        config = self.repo / tool.CONFIG
        data = json.loads(config.read_bytes())
        data["installed_script_fingerprint"] = "sha256:" + hashlib.sha256(script.read_bytes()).hexdigest()
        config.write_text(json.dumps(data))
        report = self.run_case(self.commit())
        self.assertEqual(report["mode_changes"], [dict(file="scripts/harness.py", previous="100644",
                                                      current="100755", content_changed=True)])
        self.assertEqual(script.stat().st_mode & 0o777, 0o644)

    def test_mode_only_redaction(self):
        before = {"private": (0o100755, b"same")}
        after = {"private": (0o100644, b"same")}
        self.assertEqual(tool.mode_changes(before, after), [
            dict(file="other", previous="100755", current="100644", content_changed=False)])

    def test_links_and_sources(self):
        (self.repo / "scripts").symlink_to(self.base)
        oid = self.commit()
        self.run_case(oid, "link_or_submodule")
        self.run_case("HEAD", "full_commit_required")
        for source in ["https://invalid/private", "git@host:private", "file:///private", "."]:
            self.run_case(oid, "local_path_required", source)
        link = self.base / "alias"
        link.symlink_to(self.repo)
        self.run_case(oid, "local_path_required", link)

    def test_invalid_asset(self):
        self.write("docs/knowledge/private.json", "{broken")
        self.run_case(self.commit(), "apply_failed")

    def test_mixed_endings(self):
        self.write("private.sh", "#!/bin/sh\r\nexit 1\n")
        data = self.run_case(self.commit(), "assets_failed")
        self.assertGreater(data["after"]["failures"], 0)

    def test_manual(self):
        self.write("AGENTS.md", "<!-- docs-harness:managed-entry:start -->")
        self.run_case(self.commit(), "unknown_change")

    def test_outside(self):
        self.write("CLAUDE.md", "private-bridge  \n")
        self.run_case(self.commit(), "outside_block")


if __name__ == "__main__":
    unittest.main(verbosity=2)
