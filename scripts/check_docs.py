"""Run source governance and optionally the full suite with a locked TS parser."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "packages/docs-harness"
MODULES = ROOT / "packages/agent-fast/node_modules"


def check(*args):
    result = subprocess.run(
        [sys.executable, "scripts/harness.py", *args, "--json"],
        cwd=ROOT, stdout=subprocess.PIPE, text=True,
    )
    print(result.stdout, flush=True)
    result.check_returncode()
    return json.loads(result.stdout)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tests", action="store_true")
    args = parser.parse_args()
    os.environ["DOCS_HARNESS_TS_MODULE_DIR"] = str(MODULES)
    if not (MODULES / "typescript/lib/typescript.js").is_file():
        sys.exit("Missing TypeScript. Run npm ci --prefix packages/agent-fast for full checks.")
    release = check("release", "sync", "--strict")
    if Path(release["target"]) != DOCS or release["status"] != "consistent":
        sys.exit("Unexpected release source or inconsistent versions")
    counts = check("assets-check", "--target", ".", "--strict")["checked"]
    plans = counts.pop("plans")
    if not all([plans["live_docs"], plans["markdown_files"],
                *(counts[k] for k in ("knowledge", "acceptance", "adr", "script_hygiene", "structure", "cross"))]):
        sys.exit("Empty source asset check")
    if args.tests:
        os.chdir(DOCS)
        sys.path[0] = str(DOCS)  # Match python -m unittest for tests.* registry IDs.
        suite = unittest.defaultTestLoader.discover("tests")
        result = unittest.TextTestRunner(verbosity=2).run(suite)
        if not result.testsRun or not result.wasSuccessful():
            sys.exit(1)
        if any(".test_ts_" in test.id() for test, _ in result.skipped):
            sys.exit("Required TypeScript coverage skipped")


if __name__ == "__main__":
    main()
