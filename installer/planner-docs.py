"""Render Docs templates and Codex identities without touching a host directory."""
import json
import os
from pathlib import Path
import shlex
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/docs-harness/scripts"))
import host_hooks as hooks
import host_hook_targets as targets
import host_rules as rules


def render(host, home, groups=None, handler=None):
    script = hooks.canonical_hook_script_path(home)
    cmd = hooks._hook_command_string(script)
    if host == "codex":
        if handler:
            label = "session_start"
            result = {}
        else:
            if os.name != "nt":
                cmd = shlex.join(["python3", script.as_posix()])
            i, j, handler = hooks._codex_stop(groups, cmd)
            label = "stop"
            result = dict(index=i, handler=handler, keys=targets._codex_state_keys(
                home / ".codex/hooks.json", label, i, j, is_windows=os.name == "nt"))
        result["digest"] = targets.codex_command_hook_hash(
            label, handler["command"], timeout=handler.get("timeout", hooks.CODEX_DEFAULT_TIMEOUT),
            status_message=handler.get("statusMessage"))
        return result
    if host == "dsh":
        return targets._dsh_insert_row(script)
    stop = dict(type="command", command=cmd, timeout=hooks.HOOK_TIMEOUT_SECONDS)
    if host == "antigravity":
        context = hooks._hook_command_string(hooks.canonical_context_hook_script_path(home), no_site=True)
        return dict(entries={
            hooks.HOOK_ENTRY_ID: dict(enabled=True, Stop=[stop]),
            hooks.CONTEXT_HOOK_ENTRY_ID: dict(enabled=True, PreInvocation=[
                dict(type="command", command=context, timeout=hooks.CONTEXT_HOOK_TIMEOUT_SECONDS)]),
        }, rules={r.filename: r.content for r in rules._selected_antigravity_rules()})
    if host == "zcode":
        exe, args = hooks._hook_command_parts(script)
        stop = dict(type="command", command=exe, args=args)
    return dict(hooks=[stop])


request = json.loads(sys.stdin.buffer.read())
request["home"] = Path(request["home"])
print(json.dumps(render(**request)))
