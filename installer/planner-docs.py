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


def render(host, home, groups=None, pre_groups=None, handler=None):
    script = hooks.canonical_hook_script_path(home)
    cmd = hooks._hook_command_string(script)
    if host == "codex":
        if handler:
            label = "session_start"
            result = {}
            result["digest"] = targets.codex_command_hook_hash(
                label, handler["command"], timeout=handler.get("timeout", hooks.CODEX_DEFAULT_TIMEOUT),
                status_message=handler.get("statusMessage"))
            return result
        if os.name != "nt":
            cmd = shlex.join(["python3", script.as_posix()])
        si, sj, shandler = hooks._codex_stop(groups, cmd)
        pi, pj, phandler, pmatcher = hooks._codex_pre_tool(pre_groups if pre_groups is not None else [], cmd)
        hooks_path = home / ".codex/hooks.json"
        return dict(
            index=si, handler=shandler,
            keys=targets._codex_state_keys(hooks_path, "stop", si, sj, is_windows=os.name == "nt"),
            digest=targets.codex_command_hook_hash(
                "stop", shandler["command"], timeout=shandler.get("timeout", hooks.CODEX_DEFAULT_TIMEOUT),
                status_message=shandler.get("statusMessage")),
            pre=dict(
                index=pi, matcher=targets.CODEX_PRE_TOOL_MATCHER, handler=phandler,
                keys=targets._codex_state_keys(hooks_path, "pre_tool_use", pi, pj, is_windows=os.name == "nt"),
                digest=targets.codex_command_hook_hash(
                    "pre_tool_use", phandler["command"], timeout=phandler.get("timeout", hooks.CODEX_DEFAULT_TIMEOUT),
                    status_message=phandler.get("statusMessage"), matcher=pmatcher),
            ),
        )
    if host == "dsh":
        return targets._dsh_insert_row(script)
    stop = dict(type="command", command=cmd, timeout=hooks.HOOK_TIMEOUT_SECONDS)
    if host == "antigravity":
        context = hooks._hook_command_string(hooks.canonical_context_hook_script_path(home), no_site=True)
        return dict(entries={
            hooks.HOOK_ENTRY_ID: dict(
                enabled=True, Stop=[stop],
                PreToolUse=[dict(matcher=targets.ANTIGRAVITY_PRE_TOOL_MATCHER, hooks=[stop])],
            ),
            hooks.CONTEXT_HOOK_ENTRY_ID: dict(enabled=True, PreInvocation=[
                dict(type="command", command=context, timeout=hooks.CONTEXT_HOOK_TIMEOUT_SECONDS)]),
        }, rules={r.filename: r.content for r in rules._selected_antigravity_rules()})
    if host == "zcode":
        exe, args = hooks._hook_command_parts(script)
        stop = dict(type="command", command=exe, args=args)
    if host == "claude":
        return dict(hooks=[stop], preToolUse=dict(matcher=targets.CLAUDE_PRE_TOOL_MATCHER, hooks=[stop]))
    return dict(hooks=[stop])


request = json.loads(sys.stdin.buffer.read())
request["home"] = Path(request["home"])
print(json.dumps(render(**request)))
