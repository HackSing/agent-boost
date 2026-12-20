"""Run from the merged source tree. No package installation required."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SPEC = json.loads((HERE / "shared.json").read_text())
sys.path.insert(0, str(HERE.parent / "packages/docs-harness/scripts"))


def expect(label, actual, expected):
    if actual != expected:
        raise AssertionError(f"{label}: got {actual!r}, expected {expected!r}")


def probes():
    import plan_root_cause_hook as hook

    tools = SPEC["tools"]
    aliases = {prefix + name: name for prefix in SPEC["prefixes"].values()
               for name in tools if prefix}
    expect("Python aliases", hook.FAST_ALIASES, aliases)
    cases = {**tools, **{key: tools[value] for key, value in aliases.items()},
             **dict.fromkeys(SPEC["unknown"])}
    for name, flag in cases.items():
        state = dict.fromkeys(tools.values(), False)
        hook._record_tool_call(name, SPEC["probeArgs"], state)
        expect(name, [k for k, v in state.items() if v], [flag] if flag else [])
    return cases


def workspace(root):
    import harness

    def git(*args):
        subprocess.run(["git", *args], cwd=root, check=True, stdout=subprocess.DEVNULL)

    git("init", "-q")
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "-qm", "fixture")
    git("worktree", "add", "-q", "--detach", "linked")
    identities = {}
    for path in (root, root / "linked"):
        private = harness.git_dir(path)
        common = harness.git_common_dir(path)
        expect("common", common, root / ".git")
        expect("linked", private != common, path != root)
        expect("runtime", harness.runtime_parent(path), private / "docs-harness")
        identities[str(path)] = {"private": str(private), "shared": str(common)}
    return identities


def rules(root):
    import asset_checks

    cap = SPEC["ruleFileMaxBytes"]
    expect("Harness byte limit", asset_checks.AGENTS_FILE_MAX_BYTES, cap)
    for size in (cap - 1, cap, cap + 1):
        path = root / str(size)
        path.mkdir()
        (path / "AGENTS.md").write_bytes("界".encode() * (size // 3) + b"x" * (size % 3))
        budget = asset_checks.inspect_agents_file_budget(path)
        expect(str(size), budget["status"] == "exceeded", size > cap)


def check(home):
    import host_hooks

    cases = probes()
    identities = workspace(home)
    rules(home)
    host_hooks._write_codex_config(home, "python3 plan_root_cause_hook.py")
    expect("user config", SPEC["codex"]["file"], ".codex/hooks.json")
    doc = json.loads((home / SPEC["codex"]["file"]).read_text())
    expect("Harness event", list(doc["hooks"]), ["Stop", "PreToolUse"])
    subprocess.run(["node", HERE / "probe.mjs"], cwd=home, check=True, text=True,
                   input=json.dumps(dict(spec=SPEC, cases=cases, identities=identities, doc=doc)))
    print(f"PASS {len(cases)} tool cases in Python + Node, rule bytes, worktrees, Codex hooks")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp).resolve()
        path = os.environ["PATH"]
        os.environ.clear()
        os.environ.update(PATH=path, HOME=str(home), TMPDIR=str(home),
                          GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                          GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="core.hooksPath",
                          GIT_CONFIG_VALUE_0=os.devnull, npm_config_offline="true",
                          npm_config_update_notifier="false")
        os.chdir(home)
        check(home)
