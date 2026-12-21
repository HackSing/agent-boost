"""Installed Git pre-commit entry. Use the pinned checker against worktree data."""
import argparse
import json
from pathlib import Path
import sys

BASE = Path(__file__).resolve().parents[1]


def check():
    sys.path.insert(0, str(BASE / "packages/agent-fast/dist"))
    import fast_stats as stats

    daily = stats.BASE / "daily"
    stats.secure(daily, True)
    policy = json.loads(stats.read(daily / "policy.json"))
    root = Path.cwd()
    if policy.get("version") != 1 or "development" not in policy or str(root) not in stats.roots(policy["development"]):
        return 0
    target = root / "packages/docs-harness"
    if target.resolve() != target or not (target / "scripts/harness.py").is_file():
        sys.exit("Missing Docs Harness source or unsafe target.")
    sys.path.insert(0, str(BASE / "packages/docs-harness/scripts"))
    import harness

    # Same fast asset checks as scripts/githooks/pre-commit. Call the checker
    # once, without CLI invocation logs or loading hooks from a mutable checkout.
    code, result = harness.command_assets_check(
        argparse.Namespace(target=str(target), fast=True, strict=False, json=True)
    )
    if code:
        harness.emit(result, False)
    else:
        print("Docs Harness source assets-check --fast passed")
    return code


if __name__ == "__main__":
    sys.exit(check())
