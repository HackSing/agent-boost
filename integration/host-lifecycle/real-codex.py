"""Opt-in offline macOS probe. No threads/turns or hook execution via Codex."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from threading import Timer
import tomllib

CLI = Path(__file__).resolve().parents[2] / "installer/cli.mjs"
PROFILE = '''(version 1)(allow default)(deny network*)
(deny file-read* (subpath "/Users"))
(deny mach-lookup (global-name "com.apple.securityd"))'''
EVENTS = {"SessionStart": ("session_start", "sessionStart"), "Stop": ("stop", "stop")}


def query(binary, cwd, env):
    args = [*binary, "app-server", "-c", 'cli_auth_credentials_store="file"']
    with subprocess.Popen(args, env=env, cwd=cwd, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as proc:
        timer = Timer(20, proc.kill)
        timer.start()

        def send(**args):
            print(json.dumps(dict(jsonrpc="2.0", **args)), file=proc.stdin, flush=True)

        def response(request):
            for line in proc.stdout:
                msg = json.loads(line)
                if msg.get("id") == request:
                    assert "error" not in msg, msg["error"]
                    return msg["result"]
            raise RuntimeError("Codex closed stdout or timed out")

        try:
            send(id=1, method="initialize", params={"clientInfo": {"name": "hook_probe", "version": "1"}})
            assert response(1)["codexHome"] == env["CODEX_HOME"]
            send(method="initialized")
            send(id=2, method="hooks/list", params={"cwds": [str(cwd)]})
            row, = response(2)["data"]
            assert row["cwd"] == str(cwd) and not row["errors"] and not row["warnings"]
            return row["hooks"]
        finally:
            timer.cancel()
            proc.kill()


def scenario(root, binary, mixed, remove):
    home, cwd = root / "fake home", root / "work"
    codex = home / ".codex"
    hooks, config = codex / "hooks.json", codex / "config.toml"
    codex.mkdir(parents=True)
    cwd.mkdir()
    env = dict(HOME=str(home), CODEX_HOME=str(codex), TMPDIR=str(root / "tmp"),
               PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
               npm_config_update_notifier="false", npm_config_offline="true",
               PYTHONDONTWRITEBYTECODE="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    (root / "tmp").mkdir()
    for key in ("CONFIG_HOME", "DATA_HOME", "CACHE_HOME", "STATE_HOME", "RUNTIME_DIR"):
        env["XDG_" + key] = str(root / key)
        Path(env["XDG_" + key]).mkdir(mode=0o700)

    def apply(action, module):
        cmd = [shutil.which("node"), CLI, action, "--host", "codex", "--module", module,
               "--home", home, "--apply", "--json"]
        result = json.loads(subprocess.check_output(cmd, env=env, cwd=cwd, timeout=30))
        assert result["ok"]
        return result["changes"]

    apply("install", "both")
    groups = json.loads(hooks.read_text())["hooks"]
    assert "matcher" not in groups["SessionStart"][0] and groups["Stop"][0]["matcher"] == ""
    if mixed:
        # Reuse exact product commands, then adopt them as pre-existing mixed groups.
        apply("uninstall", "both")
        for event, group in groups.items():
            group[0]["hooks"].insert(0, {"type": "command", "command": "echo " + event})
        hooks.write_text(json.dumps({"hooks": groups}))
        config.write_text("".join(f"[hooks.state.'{hooks}:{key}:0:0']\nenabled = false\n"
                                  for key, _ in EVENTS.values()))
        original = {row["key"]: row for row in query(binary, cwd, env)}
        assert len(original) == 4
        apply("install", "both")

    def verify(stage, active):
        prior = hooks.read_bytes(), config.read_bytes()
        states = tomllib.loads(config.read_text())["hooks"]["state"]
        entries = query(binary, cwd, env)
        assert prior == (hooks.read_bytes(), config.read_bytes())
        rows = {entry["key"]: entry for entry in entries}
        assert len(rows) == len(entries)
        for event, (key, name) in EVENTS.items():
            prefix = f"{hooks}:{key}:0:"
            if mixed:
                other = rows.pop(prefix + "0")
                assert other["command"] == "echo " + event and other["enabled"] is False
                assert states[prefix + "0"] == {"enabled": False}
            managed = prefix + str(int(mixed))
            if event not in active:
                assert managed not in states
                if mixed:
                    # Uninstall must restore the untrusted, user-owned handler.
                    restored = rows.pop(managed)
                    assert restored == original[managed] and restored["trustStatus"] == "untrusted"
                    assert json.loads(hooks.read_text())["hooks"] == groups
                continue
            row = rows.pop(managed)
            assert row["eventName"] == name and row["sourcePath"] == str(hooks)
            assert row["command"] == groups[event][0]["hooks"][-1]["command"]
            digest = states[managed]["trusted_hash"]
            print(json.dumps(dict(mixed=mixed, remove=remove, stage=stage, event=event,
                                  trusted_hash=digest, currentHash=row["currentHash"],
                                  trustStatus=row["trustStatus"])), flush=True)
            assert row["enabled"] is True and row["trustStatus"] == "trusted"
            assert digest and digest == row["currentHash"]
        assert not rows

    verify("install", EVENTS)
    assert apply("install", "both") == []
    verify("reinstall", EVENTS)
    apply("uninstall", remove)
    verify("uninstall", {"Stop" if remove == "fast" else "SessionStart"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    path = parser.parse_args().binary.resolve(strict=True)
    if not __debug__ or sys.platform != "darwin" or not path.is_file():
        parser.error("Requires macOS, Python assertions and a native Codex executable")
    binary = ["/usr/bin/sandbox-exec", "-p", PROFILE, path]
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="hook-probe-") as tmp:
        scratch = Path(tmp) / "tmp"
        scratch.mkdir()
        version_env = {"HOME": tmp, "CODEX_HOME": tmp, "TMPDIR": str(scratch),
                       "XDG_CONFIG_HOME": tmp, "XDG_CACHE_HOME": tmp, "XDG_DATA_HOME": tmp}
        version = subprocess.check_output([*binary, "--version"], cwd=tmp, text=True, timeout=10,
                                          env=version_env)
        assert version.startswith("codex-cli "), version
        print(version.strip(), flush=True)
        for mixed in (False, True):
            for remove in ("fast", "docs"):
                scenario(Path(tmp) / f"{mixed}-{remove}", binary, mixed, remove)
