"""Offline POSIX rehearsal of committed HEAD. Pass a populated npm cache directory."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

OLD = "c29cb7cc8d13a68b0dda506ef42402dd4bef079d"
ROOT = Path(__file__).resolve().parents[1]


def rehearse(tmp, cache):
    home, prefix = tmp / "home", tmp / "prefix"
    home.mkdir()
    shutil.copytree(cache / "_cacache", tmp / "cache/_cacache")
    env = dict(HOME=str(home), PATH=os.environ["PATH"], TMPDIR=str(tmp),
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file",
               npm_config_cache=str(tmp / "cache"), npm_config_prefix=str(prefix),
               npm_config_offline="true", npm_config_audit="false", npm_config_update_notifier="false")

    repo = tmp / "agent-fast"

    def run(*args, cwd=repo, stdin=None):
        result = subprocess.run(args, cwd=cwd, env=env, text=True, input=stdin,
                                capture_output=True, timeout=90)
        if result.returncode:
            raise RuntimeError(f"{args} failed: {result.stderr}")
        return result.stdout + result.stderr

    def handshake(*cmd):
        request = dict(jsonrpc="2.0", id=1, method="initialize",
                       params=dict(protocolVersion="2024-11-05", capabilities={},
                                   clientInfo=dict(name="cutover", version="1")))
        return json.loads(run(*cmd, stdin=json.dumps(request) + "\n"))["result"]["serverInfo"]

    def snapshot():
        return [(p.name, p.stat().st_mode, p.stat().st_mtime_ns, p.read_bytes())
                for p in sorted((repo / "dist").iterdir())]

    cli, mcp = prefix / "bin/agent-fast", prefix / "bin/agent-fast-mcp"
    fast = repo / "packages/agent-fast"
    run("git", "clone", "--no-local", "--quiet", ROOT, repo, cwd=tmp)
    head = run("git", "rev-parse", "HEAD").strip()
    run("npm", "ci", "--prefix", "packages/agent-fast")
    assert "[agent-fast] 警告" not in run("npm", "run", "build")
    assert not (repo / "dist").exists()
    run("git", "checkout", "--detach", OLD)
    run("npm", "ci")
    run("npm", "run", "build")
    run("npm", "link")
    old = snapshot()
    assert len(old) == 4 and run(cli, "--version").strip() == "0.1.0"
    # The old entry checks argv[1] for the filename and exits silently via npm's alias.
    assert mcp.resolve() == repo / "dist/mcp-server.mjs"
    assert handshake("node", mcp.resolve()) == dict(name="agy-fast", version="0.3.5")
    run("git", "checkout", "--detach", head)
    run("npm", "ci", "--prefix", "packages/agent-fast")
    log = run("npm", "run", "build")
    assert all(s in log for s in ("[agent-fast] 警告", "npm link", "宿主", "packages/agent-fast"))
    run("git", "check-ignore", "dist/agent-fast.mjs")
    assert snapshot() == old and run(cli, "--version").strip() == "0.1.0"
    assert mcp.resolve() == repo / "dist/mcp-server.mjs"
    run("npm", "link", cwd=fast)
    version = json.loads((fast / "package.json").read_text())["version"]
    assert cli.resolve() == fast / "dist/agent-fast.mjs" and run(cli, "--version").strip() == version
    assert mcp.resolve() == fast / "dist/mcp-server.mjs"
    assert handshake(mcp) == dict(name="agent-fast", version=version)
    assert snapshot() == old
    print(f"Clean build, legacy warning, four unchanged files, link 0.1.0 -> {version} and MCP passed")


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 2:
        sys.exit("Usage: python3 -IBS integration/fast-cutover.py NPM_CACHE")
    with tempfile.TemporaryDirectory() as directory:
        rehearse(Path(directory).resolve(), Path(sys.argv[1]))
