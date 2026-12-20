#!/usr/bin/env python3
"""Run the original CLI without changing the caller's working directory."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packages/docs-harness/scripts"))
from harness import main

if __name__ == "__main__":
    sys.exit(main(source_alias=ROOT))
