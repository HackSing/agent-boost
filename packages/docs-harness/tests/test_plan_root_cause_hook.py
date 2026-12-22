"""确定性方案治本 Stop Hook 门禁、跨宿主解析与防误拦回归测试。"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import plan_root_cause_hook as hook_mod  # noqa: E402
from plan_delivery_gate import attest_plan_paths, verify_plan_paths  # noqa: E402
from plan_root_cause_hook import (  # noqa: E402
    ANTIGRAVITY_CHALLENGE_REASON,
    CHALLENGE_REASON,
    PLAN_CHALLENGE_REASON,
    _extract_turn_summary,
    evaluate_stop,
)


class StopHookDeterministicGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name).resolve()
        self.attest = self.tmp_dir / "attestations.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_jsonl(self, name: str, entries: list[dict]) -> str:
        path = self.tmp_dir / name
        with path.open("w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        return str(path)

    def _eval_agy(
        self, name: str, user_text: str, reply: str, guard_name: str, *,
        tool_calls: list[dict] | None = None, cwd: str | None = None,
        diag_name: str | None = None,
    ) -> dict:
        calls = tool_calls if tool_calls is not None else [
            {"name": "read_file", "args": {"Path": '"scripts/host_rules.py"'}}
        ]
        tpath = self._write_jsonl(name, [
            {"type": "USER_INPUT", "content": f"<USER_REQUEST>\n{user_text}\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": calls},
            {"type": "PLANNER_RESPONSE", "content": reply},
        ])
        diag = (self.tmp_dir / diag_name) if diag_name else None
        return evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "conversationId": f"conv-{name}",
                "cwd": cwd or str(self.tmp_dir),
                "transcriptPath": tpath,
                "lastUserInput": user_text,
            },
            guard_cache_path=self.tmp_dir / guard_name,
            attestation_path=self.attest,
            diag_log_path=diag,
        )

    def test_free_text_replies_never_trigger_without_plan_artifact(self) -> None:
        # 无论正文如何措辞（口头方案、选项对比、编号排查、收尾汇报、旧猜词触发句），未落盘方案文件均不误拦
        samples = (
            ("oral_plan", "确定要做", "下面是一份**可直接开工的最小落地方案**：\n### 一、总体方案与结论\n### 需要你拍板的 2 件事"),
            ("options", "评估一下要不要补统计", "### 三个方案对比\n- 方案 A\n- 方案 B\n请确认选择哪一项后再开始改动。"),
            ("old_bypass", "导出为何重复", "导出路径未经过缓存层，根因是缓存层失效。"),
            ("old_metric", "优化完多快", "尚未实测，却保证延时2毫秒、误差0像素。"),
            ("old_workaround", "卡住15秒怎么修", "暂不动底层，先在上层加兜底重试补丁。"),
            ("readonly", "拆分耗时", "耗时拆分结论：1. 原型生成 3 遍；2. 并发子智能体重复读底座。"),
            ("closeout", "按方案执行", "### 结果\n已全部完成。\n### 要你定\n无。\n### 局限\n无。"),
        )
        for tag, prompt, reply in samples:
            with self.subTest(tag=tag):
                res = self._eval_agy(f"free_{tag}.jsonl", prompt, reply, f"guard_{tag}.json")
                self.assertEqual(res, {})

    def test_written_plan_file_triggers_once_and_ignores_unrelated_verified_workspace_plan(self) -> None:
        # 回归：工作区躺着另一会话刚复核过的旧方案文件，不得把本轮纯问答短路成 verified_plan_artifact，
        # 也不得在复核本轮方案 A 时把仓库里另一个未审方案 B 连带签发凭证。
        repo = self.tmp_dir / "repo"
        (repo / "docs" / "plans").mkdir(parents=True)
        unrelated_verified = repo / "docs" / "plans" / "unrelated-verified.md"
        unrelated_verified.write_text("# Other Session Plan\n", encoding="utf-8")
        unrelated_unverified = repo / "docs" / "plans" / "unrelated-unverified.md"
        unrelated_unverified.write_text("# Other Unreviewed Plan\n", encoding="utf-8")
        attest_plan_paths([unrelated_verified], session_hash="other-sess", via="stop_review", store_path=self.attest)

        # 1. 本轮只读问答 -> 必须返回 no_trigger，而非 verified_plan_artifact
        res_qa = self._eval_agy(
            "qa_with_old_plan.jsonl",
            "确定要做",
            "下面是一份可直接开工的最小落地方案，请拍板。",
            "guard_qa.json",
            cwd=str(repo),
            diag_name="diag_qa.jsonl",
        )
        self.assertEqual(res_qa, {})
        qa_rec = json.loads((self.tmp_dir / "diag_qa.jsonl").read_text(encoding="utf-8").strip())
        self.assertEqual(qa_rec["reason_code"], "no_trigger")

        # 2. 本轮真实写入方案 A（同时顺手更新 docs/INDEX.md 与 CHANGELOG.md）-> 必须拦截 1 轮，不被误判为 edited_code
        plan_a = repo / "docs" / "plans" / "ios-offer-code.md"
        plan_a.write_text("# iOS Offer Code Plan v1\n", encoding="utf-8")
        calls = [
            {"name": "read_file", "args": {"Path": '"app/lib/membership.dart"'}},
            {"name": "write_file", "args": {"Path": json.dumps(str(plan_a))}},
            {"name": "edit_file", "args": {"Path": json.dumps(str(repo / "docs" / "INDEX.md"))}},
            {"name": "edit_file", "args": {"Path": json.dumps(str(repo / "CHANGELOG.md"))}},
        ]
        hit = self._eval_agy(
            "plan_a.jsonl",
            "出 iOS 优惠码落地方案",
            "已落盘方案，请审阅。",
            "guard_plan_a.json",
            tool_calls=calls,
            cwd=str(repo),
            diag_name="diag_plan_a.jsonl",
        )
        self.assertEqual(hit, {"decision": "continue", "reason": ANTIGRAVITY_CHALLENGE_REASON})
        # 同轮二次触发由防重缓存拦截
        hit2 = self._eval_agy(
            "plan_a.jsonl",
            "出 iOS 优惠码落地方案",
            "已落盘方案，请审阅。",
            "guard_plan_a.json",
            tool_calls=calls,
            cwd=str(repo),
        )
        self.assertEqual(hit2, {})

        # 3. 复核完成续跑（continuationActive=True）只签发方案 A，不得连带签发 unrelated_unverified
        tpath_a = str(self.tmp_dir / "plan_a.jsonl")
        followup = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": True,
                "conversationId": "conv-plan_a.jsonl",
                "cwd": str(repo),
                "transcriptPath": tpath_a,
                "lastUserInput": "出 iOS 优惠码落地方案",
            },
            guard_cache_path=self.tmp_dir / "guard_plan_a_follow.json",
            attestation_path=self.attest,
        )
        self.assertEqual(followup, {})
        ver = verify_plan_paths([plan_a, unrelated_unverified], store_path=self.attest)
        self.assertEqual(len(ver["verified"]), 1)
        self.assertIn("ios-offer-code.md", ver["verified"][0])
        self.assertEqual(len(ver["unverified"]), 1)
        self.assertIn("unrelated-unverified.md", ver["unverified"][0])

    def test_plan_tools_and_exemptions(self) -> None:
        # 通过 harness_plan_create 或未解析磁盘路径的 plan create 仍能确定性拦截
        base = {
            "prompt": "冻结方案",
            "last_assistant_message": "已完成方案创建。",
            "turn_summary": {"created_plan": True},
        }
        hit = evaluate_stop(base, guard_cache_path=self.tmp_dir / "g1.json", attestation_path=self.attest)
        self.assertEqual(hit, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})
        for idx, extra in enumerate((
            {"prompt": "跳过反证，冻结方案"},
            {"prompt": "这是系统性的治本方案吗？"},
            {"turn_summary": {"created_plan": True, "asked_user": True}},
            {"turn_summary": {"created_plan": True, "edited_code": True}},
            {"stop_hook_active": True},
        )):
            with self.subTest(extra=extra):
                res = evaluate_stop(
                    {**base, **extra},
                    guard_cache_path=self.tmp_dir / f"skip_{idx}.json",
                    attestation_path=self.attest,
                )
                self.assertEqual(res, {})

    def test_orca_bot_session_is_exempt_without_plan_artifact(self) -> None:
        proposal_reply = "修复方案：直接调整状态所有者层，等你拍板。"
        tpath = self._write_jsonl("orca_bot.jsonl", [
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n帮我出个修复方案\n</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "read_file", "args": {"Path": '"SOUL.md"'}}]},
            {"type": "PLANNER_RESPONSE", "content": proposal_reply},
        ])
        for payload, fallback in (
            (
                {
                    "hookEventName": "Stop",
                    "terminationReason": "NO_TOOL_CALL",
                    "fullyIdle": True,
                    "continuationActive": False,
                    "cwd": r"C:\fixture\.orca\bots\test",
                    "transcriptPath": tpath,
                    "lastUserInput": "帮我出个修复方案",
                },
                "",
            ),
            (
                {
                    "hookEventName": "Stop",
                    "terminationReason": "NO_TOOL_CALL",
                    "fullyIdle": True,
                    "continuationActive": False,
                    "transcriptPath": tpath,
                    "lastUserInput": "帮我出个修复方案",
                },
                r"C:\fixture\.orca\bots\test",
            ),
            (
                {
                    "hook_event_name": "Stop",
                    "session_id": "codex-bot-1",
                    "stop_hook_active": False,
                    "cwd": (self.tmp_dir / ".orca" / "bots" / "test").as_posix(),
                    "last_assistant_message": proposal_reply,
                },
                "",
            ),
        ):
            self.assertEqual(
                evaluate_stop(payload, guard_cache_path=self.tmp_dir / "guard_bot.json", fallback_cwd=fallback, attestation_path=self.attest),
                {},
            )

    def test_orca_antigravity_worker_uses_concise_challenge_without_repeat_prompt(self) -> None:
        orca_dir = self.tmp_dir / "orca" / "agy-sessions" / "abc123" / "brain" / "conv1"
        orca_dir.mkdir(parents=True)
        plan_file = self.tmp_dir / "docs" / "plans" / "worker-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Worker Fix\n", encoding="utf-8")
        tpath = orca_dir / "transcript.jsonl"
        with tpath.open("w", encoding="utf-8") as handle:
            for item in (
                {"type": "USER_INPUT", "content": "<USER_REQUEST>\n帮我给个修复方案\n</USER_REQUEST>"},
                {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "write_file", "args": {"Path": json.dumps(str(plan_file))}}]},
                {"type": "PLANNER_RESPONSE", "content": "已写入方案文件。"},
            ):
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        res = evaluate_stop(
            {
                "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": True,
                "continuationActive": False,
                "cwd": str(self.tmp_dir),
                "transcriptPath": str(tpath),
                "lastUserInput": "帮我给个修复方案",
            },
            guard_cache_path=self.tmp_dir / "guard_orca_worker.json",
            attestation_path=self.attest,
        )
        self.assertEqual(res, {"decision": "continue", "reason": CHALLENGE_REASON})
        self.assertNotIn("Worked for", res["reason"])

    def test_codex_rollout_transcript_triggers_on_plan_and_skips_after_code_patch(self) -> None:
        plan_file = self.tmp_dir / "docs" / "plans" / "timeout-fix.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# Timeout Fix\n", encoding="utf-8")
        plan_t = self._write_jsonl("codex_plan.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions\n<INSTRUCTIONS>rules</INSTRUCTIONS>"}]}},
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "配对页卡住 15 秒，给个修复方案"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec", "input": "await tools.mcp__agent_fast__apply_edits({edits:[{path:'docs/plans/timeout-fix.md'}]})"}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "方案已写入 docs/plans/timeout-fix.md。"}]}},
        ])
        hit = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-rollout-1",
                "turn_id": "turn-1",
                "cwd": str(self.tmp_dir),
                "transcript_path": plan_t,
                "stop_hook_active": False,
                "last_assistant_message": "方案已写入 docs/plans/timeout-fix.md。",
            },
            guard_cache_path=self.tmp_dir / "guard_codex_plan.json",
            attestation_path=self.attest,
        )
        self.assertEqual(hit, {"decision": "block", "reason": PLAN_CHALLENGE_REASON})

        edited_t = self._write_jsonl("codex_edited.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "帮我修一下这个超时问题"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec", "input": "await tools.apply_patch({patch:'*** Begin Patch\\n*** Update File: src/ble.ts\\n+fix\\n*** End Patch'})"}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "原例与取消分支均验证通过。"}]}},
        ])
        skip = evaluate_stop(
            {
                "hook_event_name": "Stop",
                "session_id": "codex-rollout-2",
                "turn_id": "turn-2",
                "cwd": str(self.tmp_dir),
                "transcript_path": edited_t,
                "stop_hook_active": False,
                "last_assistant_message": "原例与取消分支均验证通过。",
            },
            guard_cache_path=self.tmp_dir / "guard_codex_edit.json",
            attestation_path=self.attest,
        )
        self.assertEqual(skip, {})

    def test_fast_events_across_hosts(self) -> None:
        cases = [
            (tool, {}, "inspected_code") for tool in ("batch_search", "quick_outline", "read_slices")
        ] + [
            ("apply_edits", {"edits": [{"path": "src/a.ts"}]}, "edited_code"),
            ("apply_edits", {"edits": [{"path": "docs/plans/a.md"}]}, "created_plan"),
            ("apply_edits", {"edits": [{"path": "docs/plans/a.md"}, {"path": "docs/INDEX.md"}]}, "created_plan"),
            ("apply_edits", {"edits": [{"path": "docs/plans/a.md"}, {"path": "src/a"}]}, "created_plan edited_code"),
            ("run_checks", {"commands": [{"command": "python scripts/harness.py plan create"}]}, "created_plan"),
            ("run_checks", {"command": "python scripts/harness.py plan create --dry-run"}, ""),
            ("run_checks", {"command": "npm test"}, ""),
        ]
        events, expected = [], []
        for prefix in ("", "mcp__agent_fast__", "mcp__agent-fast__", "mcp__agy-fast__",
                       "mcp_agy-fast_fast_", "mcp_agent-fast_fast_", "mcp_other_fast_", "mcp__other__"):
            for tool, args, flags in cases:
                name = prefix + tool
                want = set() if "other" in prefix else set(flags.split())
                encoded = json.dumps(args)
                dsh = {"type": "tool/call", "data": {"name": name, "arguments": encoded}}
                events.append(dsh)
                expected.append(sorted(want))
                for entry in (
                    dsh,
                    {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": args}]}},
                    {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": name, "args": args}]},
                    {"type": "response_item", "payload": {"type": "function_call", "name": name, "arguments": encoded}},
                    {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec",
                     "input": f"await tools['{name}']({encoded})"}},
                ):
                    with self.subTest(entry=entry):
                        _, state = _extract_turn_summary([entry])
                        self.assertEqual({k for k, v in state.items() if v is True}, want)
        plugin = (ROOT / "scripts/dsh_root_cause_plugin.mjs").as_uri()
        js = f"import {{ extractDshTurnPayload }} from {json.dumps(plugin)};\n" + """
            import { readFileSync } from 'node:fs';
            const events = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(events.map(event => {
              const { turn_summary } = extractDshTurnPayload({ session: { events: [event] } });
              return Object.keys(turn_summary).filter(key => turn_summary[key]).sort();
            })));
        """
        result = subprocess.run(["node", "--input-type=module", "-e", js], input=json.dumps(events),
                                capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), expected)

    def test_exec_literal_calls_do_not_mix_arguments(self) -> None:
        code = """
            // tools.apply_patch({})
            await tools.mcp__agent_fast__apply_edits({edits:[{path:'docs/plans/p.md', text:'tools.edit({})'},]});
            await tools.mcp__other__apply_edits({edits:[{path:'src/a'}]});
            await tools.mcp__agent_fast__batch_search({});
        """
        _, state = _extract_turn_summary([{"type": "response_item", "payload": {
            "type": "function_call", "name": "exec", "arguments": json.dumps({"code": code})}}])
        self.assertTrue(state["created_plan"])
        self.assertTrue(state["inspected_code"])
        self.assertFalse(state["edited_code"])

    def test_runtime_error_logs_error_type_without_leaking_paths(self) -> None:
        err_log = self.tmp_dir / "stop-err.jsonl"
        env = {**hook_mod.os.environ, "DOCS_HARNESS_HOOK_LOG": str(err_log)}
        with mock.patch.dict(hook_mod.os.environ, env, clear=False), \
             mock.patch.object(hook_mod, "_evaluate_stop_detailed", side_effect=OSError(53, "SECRET_PATH_XYZ")), \
             mock.patch.object(hook_mod.sys, "stdin", new=mock.MagicMock(read=lambda: json.dumps({"hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL"}))), \
             mock.patch.object(hook_mod.sys, "stdout", new=mock.MagicMock()):
            self.assertEqual(hook_mod.main(), 0)
        raw = err_log.read_text(encoding="utf-8")
        self.assertNotIn("SECRET_PATH_XYZ", raw)
        rec = json.loads(raw.strip())
        self.assertEqual(rec["reason_code"], "runtime_error")
        self.assertEqual(rec["error_type"], "OSError")

    def test_dsh_native_plugin_steers_once_on_plan_and_exempts_dispatch_and_edits(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        plan_file = self.tmp_dir / "docs" / "plans" / "dsh-stop-plan.md"
        plan_file.parent.mkdir(parents=True)
        plan_file.write_text("# DSH Plan\n", encoding="utf-8")
        plugin_url = (ROOT / "scripts" / "dsh_root_cause_plugin.mjs").resolve().as_uri()
        hook_script = str((ROOT / "scripts" / "plan_root_cause_hook.py").resolve())
        js = (
            f"const project = {json.dumps(str(self.tmp_dir))};\n"
            f"const missing = {json.dumps(str(self.tmp_dir / 'missing'))};\n"
            f"const bot = {json.dumps(str(self.tmp_dir / '.orca' / 'bots' / 'test'))};\n"
            f"const planPath = {json.dumps(str(plan_file))};\n"
            f"import {{ apply }} from {json.dumps(plugin_url)};\n"
            "const listeners = {};\n"
            "const ctx = { on: (ev, fn) => { listeners[ev] = fn; }, effect: (fn) => fn() };\n"
            f"apply(ctx, {{ hookScript: {json.dumps(hook_script)}, timeoutMs: 8000 }});\n"
            "const listener = listeners['agent/turn-stopping'];\n"
            "const steered = [];\n"
            "const makeAgent = (cwd, events) => ({\n"
            "  session: { header: { id: 'sess-' + Date.now() + '-' + Math.random() + '-' + cwd, cwd }, events },\n"
            "  steer: (msg) => steered.push({ cwd, msg }),\n"
            "});\n"
            "const events = [\n"
            "  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '给个修复方案，先别改代码' }] } },\n"
            "  { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ path: planPath }) } },\n"
            "  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '方案已落盘，请确认。' }] } } },\n"
            "];\n"
            "await listener({ agent: makeAgent(project, events), turn: 1 });\n"
            "events.push({ type: 'user/message', data: { source: { kind: 'plugin', plugin: 'docs-harness-stop-hook' }, content: [{ type: 'text', text: steered[0]?.msg?.content?.[0]?.text || '' }] } });\n"
            "await listener({ agent: makeAgent(project, events), turn: 1 });\n"
            "const botDispatch = [\n"
            "  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '派个助手查一下' }] } },\n"
            "  { type: 'tool/call', data: { name: 'bash', arguments: JSON.stringify({ command: 'orca orchestration worker-start --spec \"check\"' }) } },\n"
            "  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已派发工作助手排查并起草方案，完成后向你汇总。' }] } } },\n"
            "];\n"
            "await listener({ agent: makeAgent(bot, botDispatch), turn: 2 });\n"
            "await listener({ agent: makeAgent(missing, events.slice(0, 3)), turn: 3 });\n"
            "const edited = [events[0], { type: 'tool/call', data: { name: 'edit', arguments: { path: 'a.ts' } } }, { type: 'assistant/message', data: { content: '只改标签拼写。' } }];\n"
            "await listener({ agent: makeAgent(project, edited), turn: 4 });\n"
            "console.log(JSON.stringify({ paths: steered.map(s => s.cwd), count: steered.length, plugin: steered[0]?.msg?.source?.plugin, text: steered[0]?.msg?.content?.[0]?.text || '', hasPreExec: typeof listeners['tools/pre-execute'] === 'function' }));\n"
        )
        proc = subprocess.run(
            [node, "--input-type=module", "-e", js],
            cwd=str(ROOT),
            env={
                **hook_mod.os.environ,
                "DOCS_HARNESS_PLAN_ATTESTATION_FILE": str(self.attest),
                "DOCS_HARNESS_HOOK_LOG": "off",
                "TEMP": str(self.tmp_dir),
                "TMP": str(self.tmp_dir),
                "TMPDIR": str(self.tmp_dir),
            },
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=True,
        )
        result = json.loads(proc.stdout.strip())
        self.assertEqual(result["paths"], [str(self.tmp_dir), str(self.tmp_dir / "missing")])
        self.assertEqual(result["count"], 2)
        self.assertEqual(result["plugin"], "docs-harness-stop-hook")
        self.assertTrue(result["hasPreExec"])
        self.assertIn("[Docs Harness 补查]", result["text"])

    def test_reading_hook_source_and_user_mentions_never_false_bypass_challenge(self) -> None:
        repo = self.tmp_dir / "repo-challenge"
        plan_json = repo / "docs" / "plans" / "wake-fix.json"
        plan_md = repo / "docs" / "plans" / "wake-fix.md"
        plan_json.parent.mkdir(parents=True)
        plan_json.write_text('{"status":"frozen"}\n', encoding="utf-8")
        plan_md.write_text("> 状态：有效\n<!-- docs-harness:plan-document/v1 -->\n# Wake Fix\n", encoding="utf-8")
        spill_dir = self.tmp_dir / ".system_generated" / "steps" / "137"
        spill_dir.mkdir(parents=True)
        spill_file = spill_dir / "output.txt"
        full_receipt = json.dumps({
            "status": "frozen",
            "plan_ref": "docs/plans/wake-fix.json",
            "document_ref": "docs/plans/wake-fix.md",
            "padding": "X" * 2048,
        }, ensure_ascii=False, indent=2)
        spill_file.write_text("Command exited with code 0.\n\nCommand output:\n" + full_receipt, encoding="utf-8")
        cmd = (
            'python scripts/harness.py plan create --output "docs/plans/wake-fix.json" --dry-run --json; '
            'if ($LASTEXITCODE -eq 0) { python scripts/harness.py plan create --output "docs/plans/wake-fix.json" --json }'
        )

        # 1. Dry-run failure where conditional create branch did NOT execute -> must NOT false-trigger.
        t_dry_fail = self._write_jsonl("agy_dry_fail.jsonl", [
            {"source": "USER_EXPLICIT", "type": "USER_INPUT", "content": "<USER_REQUEST>\n出方案，看看为什么没触发 [Docs Harness 补查]\n</USER_REQUEST>"},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "tool_calls": [{"name": "run_command", "args": {"CommandLine": json.dumps(cmd)}}]},
            {"source": "MODEL", "type": "GENERIC", "exit_code": 0, "content": 'Command exited with code 0.\n\nCommand output:\n{"status":"dry_run_invalid","errors":[{"code":"x"}]}'},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "content": "预检未通过。"},
        ])
        self.assertEqual(evaluate_stop({
            "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL", "fullyIdle": True,
            "continuationActive": False, "conversationId": "conv-dry-fail", "cwd": str(repo),
            "transcriptPath": t_dry_fail, "lastUserInput": "出方案",
        }, guard_cache_path=self.tmp_dir / "g_dry_fail.json", attestation_path=self.attest), {})

        # 2. Turn reads hook source containing [Docs Harness 补查], mentions it in USER_EXPLICIT,
        #    and has truncated plan create output spilled to steps/137/output.txt -> MUST trigger!
        truncated_generic = (
            f"The tool's output was truncated due to being too long. You can find the full output in a file at {spill_file.as_uri()}.\n\n"
            'Command exited with code 0.\n\nCommand output:\n{"status":"dry_run_valid"}\n<truncated 2000 bytes>\n'
        )
        entries = [
            {"source": "USER_EXPLICIT", "type": "USER_INPUT", "content": "<USER_REQUEST>\n刚才为什么没触发 [Docs Harness 补查]？现在输出方案\n</USER_REQUEST>"},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "tool_calls": [{"name": "read_file", "args": {"Path": '"scripts/plan_root_cause_hook.py"'}}]},
            {"source": "MODEL", "type": "GENERIC", "content": 'Showing lines 1-50\n34: _CHALLENGE_CHECKS = "[Docs Harness 补查]"\n35: _LEGACY = "这是最小的治本方案吗？请只做 1 轮"'},
            {"source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": '<SYSTEM_MESSAGE>\n[Message] Task id "t1" finished with result:\nCommand exited with code 0.\n\nCommand output:\nmatched [Docs Harness 补查]\n</SYSTEM_MESSAGE>'},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "tool_calls": [{"name": "run_command", "args": {"CommandLine": json.dumps(cmd)}}]},
            {"source": "MODEL", "type": "GENERIC", "exit_code": 0, "content": truncated_generic},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "content": "方案已生成。"},
        ]
        t_real = self._write_jsonl("agy_real_hit.jsonl", entries)
        diag = self.tmp_dir / "diag_real_hit.jsonl"
        hit = evaluate_stop({
            "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL", "fullyIdle": True,
            "continuationActive": False, "conversationId": "conv-real-hit", "cwd": str(repo),
            "transcriptPath": t_real, "lastUserInput": "刚才为什么没触发 [Docs Harness 补查]？现在输出方案",
        }, guard_cache_path=self.tmp_dir / "g_real_hit.json", attestation_path=self.attest, diag_log_path=diag)
        self.assertEqual(hit, {"decision": "continue", "reason": ANTIGRAVITY_CHALLENGE_REASON})

        # 3. Real Antigravity SYSTEM_MESSAGE challenge record completes attestation for BOTH .json and .md.
        entries_after = entries + [
            {"source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": f"The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nStop hook blocked termination: {ANTIGRAVITY_CHALLENGE_REASON}\n</SYSTEM_MESSAGE>"},
            {"source": "MODEL", "type": "PLANNER_RESPONSE", "content": "已完成 1 轮治本核查。"},
        ]
        t_after = self._write_jsonl("agy_real_after.jsonl", entries_after)
        after = evaluate_stop({
            "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL", "fullyIdle": True,
            "continuationActive": False, "conversationId": "conv-real-hit", "cwd": str(repo),
            "transcriptPath": t_after, "lastUserInput": "刚才为什么没触发 [Docs Harness 补查]？现在输出方案",
        }, guard_cache_path=self.tmp_dir / "g_real_after.json", attestation_path=self.attest, diag_log_path=diag)
        self.assertEqual(after, {})
        ver = verify_plan_paths([plan_json, plan_md], store_path=self.attest)
        self.assertEqual(len(ver["verified"]), 2)

        # 4. Claude dialect: tool_result reading hook source does not set already_challenged,
        #    and failed Bash plan create (is_error=True) does not false-trigger.
        t_claude_fail = self._write_jsonl("claude_fail.jsonl", [
            {"type": "user", "message": {"role": "user", "content": "出个方案"}},
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "tu_read", "name": "Read", "input": {"file_path": "plan_root_cause_hook.py"}},
                {"type": "tool_use", "id": "tu_cmd", "name": "Bash", "input": {"command": "python3 scripts/harness.py plan create --output docs/plans/wake-fix.json"}},
            ]}},
            {"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "tu_read", "content": '_CHALLENGE_CHECKS = "[Docs Harness 补查]"'},
                {"type": "tool_result", "tool_use_id": "tu_cmd", "is_error": True, "content": "Error: missing --selection"},
            ]}},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "创建失败。"}]}},
        ])
        self.assertEqual(evaluate_stop({
            "hook_event_name": "Stop", "session_id": "claude-fail-1", "stop_hook_active": False,
            "cwd": str(repo), "transcript_path": t_claude_fail, "last_assistant_message": "创建失败。",
        }, guard_cache_path=self.tmp_dir / "g_claude_fail.json", attestation_path=self.attest), {})


if __name__ == "__main__":
    unittest.main()
