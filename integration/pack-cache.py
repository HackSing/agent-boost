"""Run python3 -IB integration/pack-cache.py with npm available, offline."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PackCacheTest(unittest.TestCase):
    def test_nested_caches_and_missing_exclusion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("package.json", "scripts/check-pack.mjs", "packages/docs-harness/package.json"):
                dest = root / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, dest)
            docs = root / "packages/docs-harness"
            entries = json.loads((docs / "package.json").read_text())["files"]
            for entry in entries:
                if entry.endswith("/"):
                    shutil.copytree(ROOT / "packages/docs-harness" / entry, docs / entry,
                                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"))
                else:
                    (docs / entry).parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(ROOT / "packages/docs-harness" / entry, docs / entry)

            def check():
                return subprocess.run(["npm", "run", "pack:check", "--", "docs-harness"],
                                      cwd=root, capture_output=True, text=True)

            for entry in entries:
                if entry.endswith("/"):
                    for name in ("__pycache__/marker", "deep/a.pyc", "deep/more/b.pyo"):
                        path = docs / entry / name
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(b"fixture")
            good = check()
            self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
            # Remove only the fixture's exclusion to exercise the archive guard.
            (docs / "evals/.npmignore").unlink()
            bad = check()
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("Unexpected Python cache in docs-harness: evals/", bad.stderr)


if __name__ == "__main__":
    unittest.main()
