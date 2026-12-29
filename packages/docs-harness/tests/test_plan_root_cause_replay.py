"""确定性方案门禁回放集、提示词契约与轻量诊断日志测试。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from plan_root_cause_hook import (  # noqa: E402
    DIAG_LOG_ENV,
    DIAG_LOG_MAX_BYTES,
    PLAN_CHALLENGE_REASON,
    _AGY_SUFFIX,
    evaluate_stop,
)


class StopHookReplayAndDiagnosticsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name).resolve()
        self.attest = self.tmp_dir / "attestations.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_codex_command_receipts_override_indirect_or_failed_calls(self) -> None:
        from plan_root_cause_hook import _extract_turn_summary
        from plan_delivery_gate import verify_plan_paths

        root = self.tmp_dir / "project with spaces"
        base = root / "docs/plans/demo"
        base.parent.mkdir(parents=True)
        paths = [base.with_suffix(ext) for ext in (".json", ".md")]
        for path in paths:
            path.write_text("original", encoding="utf-8")
        call = {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec",
                "input": "await eval(load('h'))(load('create'))"}}
        cmd = 'python scripts/harness.py plan create --target . --output "docs/plans/$s.json" --json'
        receipt = {"status": "frozen", "plan_ref": "docs/plans/demo.json", "document_ref": "docs/plans/demo.md"}
        def event(command=cmd, result=receipt, code=0):
            return {"type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "CommandExecution", "command": ["pwsh", "-Command", command],
                "cwd": root.as_uri(), "status": "completed" if not code else "failed", "exit_code": code,
                "aggregated_output": json.dumps(result, indent=2)[:-1] + "\nmore output"}}}

        reply = {"type": "response_item", "payload": {"type": "message", "role": "assistant",
                 "content": [{"type": "output_text", "text": str(paths[1])}]}}
        direct = {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command",
                  "arguments": json.dumps({"cmd": cmd})}}
        for entries in ([reply], [direct, event(code=1)], [event(cmd+" --dry-run")],
                        [event("echo " + cmd)], [event(result={"status": "dry_run_valid"})],
                        [event("python scripts/harness.py plan show")],
                        [event(), {"type": "response_item", "payload": {"type": "message", "role": "user",
                         "content": [{"type": "input_text", "text": "just read"}]}}]):
            self.assertFalse(_extract_turn_summary(entries)[1]["created_plan"], entries)
        compact = event()
        compact["payload"]["item"]["aggregated_output"] = json.dumps(dict(reversed(list(receipt.items()))))
        silent = event(cmd.replace("$s", "demo"))
        silent["payload"]["item"]["aggregated_output"] = ""
        for result, expected in [(compact, paths), (silent, paths[:1])]:
            state = _extract_turn_summary([result])[1]
            self.assertEqual(set(map(Path, state["written_plan_paths"])), set(expected))
        ps_cmd = "$py = 'C:\\Users\\freed\\Python310\\python.exe'; & $py scripts\\harness.py plan create --target . --output \"docs/plans/$s.json\" --json"
        ps_event = event(ps_cmd, receipt)
        ps_state = _extract_turn_summary([call, ps_event, reply])[1]
        self.assertEqual(set(map(Path, ps_state["written_plan_paths"])), set(paths))
        self.assertFalse(_extract_turn_summary([event(ps_cmd, receipt, code=1)])[1]["created_plan"])
        for action, status in [("create", "frozen"), ("amend", "amended")]:
            entries = [call, event(cmd.replace("create", action), dict(receipt, status=status)), reply]
            state = _extract_turn_summary(entries)[1]
            self.assertEqual(set(map(Path, state["written_plan_paths"])), set(paths))
        log = self.tmp_dir / "rollout.jsonl"
        log.write_text("\n".join(map(json.dumps, entries)), encoding="utf-8")
        payload = {"session_id": "codex", "transcript_path": str(log), "cwd": str(self.tmp_dir)}
        def stop(**extra):
            return evaluate_stop(dict(payload, **extra), guard_cache_path=self.tmp_dir / "guard",
                                 attestation_path=self.attest, diag_log_path=self.tmp_dir / "log")
        self.assertEqual(stop()["decision"], "block")
        self.assertEqual(stop(stop_hook_active=True), {})
        self.assertEqual(len(verify_plan_paths(paths, store_path=self.attest)["verified"]), 2)
        paths[1].write_text("revision", encoding="utf-8")
        self.assertEqual(len(verify_plan_paths(paths, store_path=self.attest)["stale"]), 1)

    def test_deterministic_plan_cases_and_single_hit_dedup(self) -> None:
        plan_file = self.tmp_dir / "docs" / "plans" / "layout-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Layout Fix Plan\n", encoding="utf-8")

        cases = (
            (
                "written_plan_file",
                "出一个方案，修复列表切换菜单错位。",
                "方案已写入 docs/plans/layout-fix.md。",
                {"inspected_code": True, "edited_code": False, "created_plan": True, "written_plan_paths": [str(plan_file)]},
                True,
            ),
            (
                "created_plan_without_disk_path",
                "创建一个方案合同。",
                "已完成方案创建。",
                {"inspected_code": True, "edited_code": False, "created_plan": True},
                True,
            ),
            (
                "free_text_proposal_no_file",
                "确定要做，给个方案。",
                "下面是一份最小落地方案，分四步接入，等你拍板。",
                {"inspected_code": True, "edited_code": False, "created_plan": False},
                False,
            ),
            (
                "edited_code_closeout",
                "按方案修并验证。",
                "### 结果\n已完成修复并通过全部测试。",
                {"inspected_code": True, "edited_code": True, "created_plan": False},
                False,
            ),
            (
                "readonly_qa",
                "为什么之前文字叠在一起？",
                "### 原因（已查实）\n列表容器未限制最大宽度。",
                {"inspected_code": True, "edited_code": False, "created_plan": False},
                False,
            ),
        )
        for key, user, reply, summary, should_hit in cases:
            payload = {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": f"conv-{key}",
                "cwd": str(self.tmp_dir),
                "lastUserInput": user,
                "last_assistant_message": reply,
                "turn_summary": summary,
            }
            guard = self.tmp_dir / f"guard-{key}.json"
            diag = self.tmp_dir / f"diag-{key}.jsonl"
            with self.subTest(key=key):
                first = evaluate_stop(payload, guard_cache_path=guard, diag_log_path=diag, attestation_path=self.attest)
                if should_hit:
                    self.assertEqual(first.get("decision"), "continue")
                    self.assertIn("治本", first.get("reason", ""))
                    second = evaluate_stop(payload, guard_cache_path=guard, diag_log_path=diag, attestation_path=self.attest)
                    self.assertEqual(second, {})
                    records = [json.loads(ln) for ln in diag.read_text(encoding="utf-8").splitlines() if ln.strip()]
                    self.assertEqual(len(records), 2)
                    self.assertEqual(records[0]["decision"], "continue")
                    self.assertEqual(records[1]["decision"], "pass")
                    self.assertEqual(records[1]["reason_code"], "duplicate_guard")
                else:
                    self.assertEqual(first, {})
                    records = [json.loads(ln) for ln in diag.read_text(encoding="utf-8").splitlines() if ln.strip()]
                    self.assertEqual(len(records), 1)
                    self.assertEqual(records[0]["decision"], "pass")

    def test_systemic_plan_challenge_prompt_contract_and_host_suffix(self) -> None:
        prefix = "[Docs Harness 补查]"
        self.assertTrue(PLAN_CHALLENGE_REASON.startswith(prefix))
        body = PLAN_CHALLENGE_REASON[len(prefix):]
        self.assertGreaterEqual(len(body), 200)
        self.assertLessEqual(len(body), 260)
        for token in (
            "请对当前方案做 1 轮系统性全链路治本核查：",
            "① 查清根因与真源",
            "状态归属",
            "直接读一手源码核实",
            "② 顺着调用链查全",
            "区分实际执行到的调用和无关定义",
            "同类入口、上下游路径及调用方",
            "同链路隐藏缺陷",
            "分级",
            "哪些一并修复、哪些排除及理由",
            "③ 在根因层做最小修复",
            "局部特判、假状态和临时兜底",
            "当前问题与同类场景如何验证",
            "④ 如实收口并守边界",
            "已核实无误直接维持方案收口",
            "未验证项标“待测”并给最小实验",
            "若原任务只要方案，不要改代码",
        ):
            self.assertIn(token, PLAN_CHALLENGE_REASON)

        summary = {"inspected_code": True, "edited_code": False, "created_plan": True}
        agy_hit = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-plan-agy",
                "lastUserInput": "出方案",
                "last_assistant_message": "方案已落盘。",
                "turn_summary": summary,
            },
            guard_cache_path=self.tmp_dir / "guard-plan-agy.json",
            attestation_path=self.attest,
        )
        self.assertEqual(agy_hit, {"decision": "continue", "reason": PLAN_CHALLENGE_REASON + _AGY_SUFFIX})

        claude_hit = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "sess-plan-claude",
                "stop_hook_active": False,
                "prompt": "出方案",
                "last_assistant_message": "方案已落盘。",
                "turn_summary": summary,
            },
            guard_cache_path=self.tmp_dir / "guard-plan-claude.json",
            attestation_path=self.attest,
        )
        self.assertEqual(claude_hit, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})

    def test_manual_systemic_challenge_variant_is_exempt(self) -> None:
        res = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": "conv-manual",
                "lastUserInput": "这是系统性的治本方案吗",
                "last_assistant_message": "已核查方案。",
                "turn_summary": {"inspected_code": True, "edited_code": False, "created_plan": True},
            },
            guard_cache_path=self.tmp_dir / "guard-manual.json",
            diag_log_path=self.tmp_dir / "diag-manual.jsonl",
            attestation_path=self.attest,
        )
        self.assertEqual(res, {})
        rec = json.loads((self.tmp_dir / "diag-manual.jsonl").read_text(encoding="utf-8").strip())
        self.assertEqual(rec["reason_code"], "manual_challenge")

    def test_diagnostic_log_privacy_rotation_disable_and_fail_open(self) -> None:
        script = ROOT / "scripts" / "plan_root_cause_hook.py"
        log_file = self.tmp_dir / "logs" / "stop-hook.jsonl"
        secret_prompt = "SECRET_USER_PROMPT_TOKEN_9981"
        secret_reply = "SECRET_ASSISTANT_BODY_TOKEN_7742 仅作只读说明。"
        payload = {
            "hookEventName": "Stop",
            "terminationReason": "NO_TOOL_CALL",
            "fullyIdle": True,
            "continuationActive": False,
            "conversationId": "raw-conv-id-should-be-hashed",
            "lastUserInput": secret_prompt,
            "last_assistant_message": secret_reply,
            "turn_summary": {"inspected_code": False, "edited_code": False},
        }
        env = {**os.environ, DIAG_LOG_ENV: str(log_file), "TMPDIR": str(self.tmp_dir)}
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc.stdout), {})
        raw_log = log_file.read_text(encoding="utf-8")
        self.assertNotIn(secret_prompt, raw_log)
        self.assertNotIn(secret_reply, raw_log)
        self.assertNotIn("raw-conv-id-should-be-hashed", raw_log)
        rec = json.loads(raw_log.strip())
        self.assertEqual(set(rec.keys()), {"ts", "dialect", "termination_reason", "session_hash", "decision", "reason_code", "duration_ms"})
        self.assertEqual(rec["dialect"], "antigravity")
        self.assertEqual(rec["termination_reason"], "NO_TOOL_CALL")
        self.assertEqual(rec["decision"], "pass")
        self.assertEqual(rec["reason_code"], "no_trigger")
        self.assertEqual(len(rec["session_hash"]), 12)
        self.assertGreaterEqual(rec["duration_ms"], 0.0)

        log_file.write_text("x" * (DIAG_LOG_MAX_BYTES + 16), encoding="utf-8")
        proc2 = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps({**payload, "terminationReason": "USER_CANCELED"}, ensure_ascii=False),
            env=env, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc2.stdout), {})
        self.assertTrue(log_file.with_name("stop-hook.jsonl.1").is_file())
        rotated_rec = json.loads(log_file.read_text(encoding="utf-8").strip())
        self.assertEqual(rotated_rec["reason_code"], "termination_not_no_tool_call")

        off_log = self.tmp_dir / "should_not_exist.jsonl"
        env_off = {**os.environ, DIAG_LOG_ENV: "off", "TMPDIR": str(self.tmp_dir)}
        proc_off = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env_off, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc_off.stdout), {})
        self.assertFalse(off_log.exists())

        unwritable_dir = self.tmp_dir / "not_a_file_dir"
        unwritable_dir.mkdir()
        env_bad = {**os.environ, DIAG_LOG_ENV: str(unwritable_dir), "TMPDIR": str(self.tmp_dir)}
        proc_bad = subprocess.run(
            [sys.executable, "-X", "utf8", str(script)],
            input=json.dumps(payload, ensure_ascii=False),
            env=env_bad, text=True, encoding="utf-8", capture_output=True, check=True,
        )
        self.assertEqual(json.loads(proc_bad.stdout), {})

    def test_dsh_chained_dry_run_and_failed_command_receipts(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        repo = self.tmp_dir / "dsh-repo"
        pjson = repo / "docs" / "plans" / "dsh-chained.json"
        pmd = repo / "docs" / "plans" / "dsh-chained.md"
        pjson.parent.mkdir(parents=True)
        pjson.write_text('{"status":"frozen"}\n', encoding="utf-8")
        pmd.write_text("> 状态：有效\n<!-- docs-harness:plan-document/v1 -->\n# DSH Chained\n", encoding="utf-8")
        plugin_url = (ROOT / "scripts" / "dsh_root_cause_plugin.mjs").resolve().as_uri()
        hook_script = str((ROOT / "scripts" / "plan_root_cause_hook.py").resolve())
        cmd = "python3 scripts/harness.py plan create --output docs/plans/dsh-chained.json --dry-run --json && python3 scripts/harness.py plan create --output docs/plans/dsh-chained.json --json"
        receipt = json.dumps({"status": "dry_run_valid"}) + "\n" + json.dumps({
            "status": "frozen", "plan_ref": "docs/plans/dsh-chained.json", "document_ref": "docs/plans/dsh-chained.md",
        })
        js = (
            f"import {{ apply }} from {json.dumps(plugin_url)};\n"
            "const listeners = {};\n"
            "const ctx = { on: (ev, fn) => { listeners[ev] = fn; }, effect: (fn) => fn() };\n"
            f"apply(ctx, {{ hookScript: {json.dumps(hook_script)}, timeoutMs: 8000 }});\n"
            "const steered = [];\n"
            f"const cwd = {json.dumps(str(repo))};\n"
            "const makeAgent = (id, events) => ({ session: { header: { id, cwd }, events }, steer: (m) => steered.push(m) });\n"
            "const failEvents = [\n"
            "  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '出方案' }] } },\n"
            f"  {{ type: 'tool/call', data: {{ callId: 'c1', name: 'bash', arguments: JSON.stringify({{ command: {json.dumps(cmd)} }}) }} }},\n"
            "  { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'failed' }] } } },\n"
            "  { type: 'assistant/message', data: { content: '失败了。' } },\n"
            "];\n"
            "await listeners['agent/turn-stopping']({ agent: makeAgent('dsh-f', failEvents), turn: 1 });\n"
            "const countAfterFail = steered.length;\n"
            "const okEvents = [\n"
            "  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '出方案' }] } },\n"
            f"  {{ type: 'tool/call', data: {{ callId: 'c2', name: 'bash', arguments: JSON.stringify({{ command: {json.dumps(cmd)} }}) }} }},\n"
            f"  {{ type: 'tool/result', data: {{ message: {{ toolCallId: 'c2', isError: false, content: [{{ type: 'text', text: {json.dumps(receipt)} }}] }} }} }},\n"
            "  { type: 'assistant/message', data: { content: '方案已冻结。' } },\n"
            "];\n"
            "const uid = Date.now() + '-' + Math.random();\n"
            "const okAgent = makeAgent('dsh-ok-' + uid, okEvents);\n"
            "await listeners['agent/turn-stopping']({ agent: okAgent, turn: 1 });\n"
            "okEvents.push({ type: 'user/message', data: { source: { kind: 'plugin', plugin: 'docs-harness-stop-hook' }, content: [{ type: 'text', text: steered[0]?.content?.[0]?.text || '' }] } });\n"
            "await listeners['agent/turn-stopping']({ agent: okAgent, turn: 1 });\n"
            f"const deliver = {json.dumps(f'orca orchestration send --type worker_done --report-path {pmd.as_posix()} --body ok --outcome succeeded')};\n"
            "const pre = await listeners['tools/pre-execute']({ name: 'bash', arguments: { command: deliver }, agent: okAgent, log: { turn: 1 } }, async () => ({ kind: 'allow' }));\n"
            "console.log(JSON.stringify({ countAfterFail, totalSteered: steered.length, pre }));\n"
        )
        proc = subprocess.run(
            [node, "--input-type=module", "-e", js],
            cwd=str(ROOT),
            env={
                **os.environ,
                "DOCS_HARNESS_PLAN_ATTESTATION_FILE": str(self.attest),
                "DOCS_HARNESS_HOOK_LOG": "off",
                "TEMP": str(self.tmp_dir),
                "TMP": str(self.tmp_dir),
                "TMPDIR": str(self.tmp_dir),
            },
            text=True, encoding="utf-8", capture_output=True, check=True,
        )
        out = json.loads(proc.stdout.strip())
        self.assertEqual(out["countAfterFail"], 0)
        self.assertEqual(out["totalSteered"], 1)
        self.assertEqual(out["pre"]["kind"], "allow")

    def test_non_code_artifacts_and_outside_workspace_paths_do_not_bypass_plan_gate(self) -> None:
        from plan_delivery_gate import is_non_code_doc_path  # noqa: E402

        repo = self.tmp_dir / "repo"
        plan_file = repo / "docs" / "plans" / "proto-plan.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Proto Plan\n", encoding="utf-8")

        non_code_samples = (
            str(repo / ".docs-harness" / "views" / "demo-prototype.html"),
            str(repo / ".docs-harness" / "runtime" / "task" / "packet.json"),
            str(repo / "docs" / "architecture.md"),
            str(repo / "docs" / "knowledge" / "fact.json"),
            r"C:\Users\demo\.gemini\antigravity\brain\conv-1\demo_review_spec.md",
            str(self.tmp_dir / "outside" / "notes.md"),
        )
        for sample in non_code_samples:
            self.assertTrue(is_non_code_doc_path(sample, (str(repo),)), sample)
        self.assertFalse(is_non_code_doc_path(str(plan_file), (str(repo),)))
        self.assertFalse(is_non_code_doc_path(str(repo / "src" / "main.py"), (str(repo),)))

        plugin = (ROOT / "scripts/dsh_root_cause_plugin.mjs").as_uri()
        js = f"import {{ isNonCodeDocPath, isPlanPath }} from {json.dumps(plugin)};\n" + """
            const payload = JSON.parse(process.argv[1]);
            console.log(JSON.stringify({
              nonCode: payload.samples.map(s => isNonCodeDocPath(s, payload.cwd)),
              planIsNonCode: isNonCodeDocPath(payload.plan, payload.cwd),
              planOk: isPlanPath(payload.plan),
              srcIsNonCode: isNonCodeDocPath(payload.src, payload.cwd),
            }));
        """
        node_res = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e", js, json.dumps({
                "cwd": str(repo), "samples": list(non_code_samples),
                "plan": str(plan_file), "src": str(repo / "src" / "main.py"),
            })],
            capture_output=True, text=True, check=True,
        ).stdout)
        self.assertEqual(node_res["nonCode"], [True] * len(non_code_samples))
        self.assertFalse(node_res["planIsNonCode"])
        self.assertTrue(node_res["planOk"])
        self.assertFalse(node_res["srcIsNonCode"])

        tpath = self.tmp_dir / "agy_proto_with_plan.jsonl"
        tpath.write_text("\n".join(json.dumps(item, ensure_ascii=False) for item in (
            {"type": "USER_INPUT", "content": "出个改版方案并给原型预览"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}},
                {"name": "write_file", "args": {"Path": json.dumps(non_code_samples[0])}},
                {"name": "write_file", "args": {"Path": json.dumps(non_code_samples[4])}},
            ]},
            {"type": "PLANNER_RESPONSE", "content": "方案与原型已落盘。"},
        )) + "\n", encoding="utf-8")
        hit = evaluate_stop({
            "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL", "fullyIdle": True,
            "continuationActive": False, "conversationId": "conv-proto-plan", "cwd": str(repo),
            "transcriptPath": str(tpath), "lastUserInput": "出个改版方案并给原型预览",
        }, guard_cache_path=self.tmp_dir / "g_proto_plan.json", attestation_path=self.attest)
        self.assertEqual(hit, {"decision": "continue", "reason": PLAN_CHALLENGE_REASON + _AGY_SUFFIX})


if __name__ == "__main__":
    unittest.main()
