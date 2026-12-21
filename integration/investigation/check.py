"""After npm run build: exercise generated rules and hooks without a model."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "packages/agent-fast/dist/agent-fast.mjs"


def check(home):
    env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home),
           "TMPDIR": str(home), "DSH_HOME": str(home / ".dsh"),
           "CODEX_HOME": str(home / ".codex"), "AGENT_FAST_CACHE_DIR": str(home / "cache")}

    project = home / "workspace"
    project.mkdir()

    def invoke(args, payload=None):
        return subprocess.check_output(args, cwd=project, env=env, timeout=30,
            input=json.dumps(payload) if payload is not None else "", text=True)

    invoke(["git", "init", "-q"])
    for host, rule in (("antigravity", ".gemini/config/plugins/agent-fast/rules/AGENTS.md"),
                       ("dsh", ".dsh/AGENTS.md"), ("codex", ".codex/AGENTS.md"),
                       ("claude", ".claude/CLAUDE.md")):
        args = ["node", str(ROOT/"installer/cli.mjs"), "install", "--host", host,
                "--module", "both", "--home", str(home), "--json", "--apply"]
        assert json.loads(invoke(args))["ok"]
        assert not json.loads(invoke(args))["changes"]
        text = (home / rule).read_text()
        assert text.count("first broken invariant") == 1
        print(host, "single route, idempotent", len(text.encode()), "file bytes")

    plugin = home / ".gemini/config/plugins/agent-fast"
    config = home / ".gemini/config"
    start = json.loads((plugin/"hooks.json").read_text())["agent-fast-snapshot"]["SessionStart"]
    assert len(start) == 1
    snapshot = invoke(shlex.split(start[0]["command"]), {"cwd": str(project)})
    assert "[agent-fast startup snapshot]" in snapshot and "first broken invariant" not in snapshot
    stop = json.loads((config/"hooks.json").read_text())["plan-root-cause-challenge"]["Stop"]
    assert len(stop) == 1
    cmd = shlex.split(stop[0]["command"])
    plan_file = project / "docs" / "plans" / "export-dedup.md"
    plan_file.parent.mkdir(parents=True)
    plan_file.write_text("# Export Dedup Plan\n", encoding="utf-8")
    payload = dict(
        terminationReason="NO_TOOL_CALL", conversationId="test", cwd=str(project),
        lastUserInput="导出为何重复", last_assistant_message="方案已写入 docs/plans/export-dedup.md。",
        turn_summary=dict(created_plan=True, written_plan_paths=[str(plan_file)]),
    )
    hit = json.loads(invoke(cmd, payload))
    assert hit["decision"] == "continue" and "治本" in hit["reason"]
    assert json.loads(invoke(cmd, payload)) == {}
    for case in ({}, "invalid", {"terminationReason": "NO_TOOL_CALL", "transcriptPath": "x"*5000},
                 dict(terminationReason="NO_TOOL_CALL", conversationId="other", cwd=str(project),
                      lastUserInput="导出为何重复", last_assistant_message="已核对可达调用，原例与空值通过。")):
        assert json.loads(invoke(cmd, case)) == {}
    print("Antigravity SessionStart once, targeted continue, repeat/local/empty/invalid/path error pass")
    if shutil.which("agy"):
        listing = invoke(["agy", "plugin", "list"])
        assert "agent-fast (enabled" in listing
        print("agy plugin list: enabled")
    dsh = Path("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")
    if dsh.exists():
        dump = invoke([str(dsh), "--profile", "acp", "--dump-config"])
        assert dump.count("id: docs-harness-stop-hook") == 1
        print("DSH ACP: single Stop registration")

    # Synthetic boundary probe, with a separately defined but uncalled candidate.
    (project/"frame.py").write_text("def pick(x): return x\ndef render(x): return x + 17\n")
    (project/"entry.py").write_text("from frame import render\ndef draw(a,b): return render(a),render(b)\n")
    search = invoke(["node", str(CLI), "search", "--symbol", "pick", "--text", "render(",
                     "--glob-filter", "*.py"])
    assert "frame.py" in search and "entry.py" in search
    slices = invoke(["node", str(CLI), "slice", "entry.py:1-2", "frame.py:1-2"])
    assert "return x + 17" in slices and "render(b)" in slices
    out = invoke(["python3", "-c", "from entry import draw;print(draw(10,100))"])
    assert out.strip() == "(27, 117)"
    print("Synthetic Fast query + slice:", len(search.encode()), len(slices.encode()),
          "bytes; endpoints (10,100) -> (27,117), width 90 unchanged")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        check(Path(root).resolve())
