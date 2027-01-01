"""确定性校验漏洞加固回归套件：运行态骨架占位符、方案选择合同防篡改、空壳值拒绝与补查凭证身份绑定。"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(ROOT / "scripts"))

from harness_test_base import HarnessTestBase  # noqa: E402
from plan_delivery_gate import (  # noqa: E402
    consume_pending_challenge,
    record_pending_challenge,
    verify_plan_paths,
)
from plan_root_cause_hook import evaluate_pre_tool_use  # noqa: E402


class RuntimePlaceholderHardeningTest(HarnessTestBase):
    def test_runtime_init_raw_skeleton_is_rejected_by_runtime_check_and_html_allowed(self) -> None:
        # 真实来源：直接用 runtime init 生成完整原始骨架并原样喂回 runtime check
        created = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "raw-init-check", "--surface", "api", "--risk", "simple", "--mock",
        )
        pkt_path = self.project / created["packet_ref"]
        evidence_file = pkt_path.parent / "evidence" / "run.log"
        evidence_file.write_text("API smoke test log output with concrete payload details\n", encoding="utf-8")
        res = self.run_cli(
            "runtime", "check", "--target", str(self.project),
            "--packet", created["packet_ref"], expected=2,
        )
        codes = {err["code"] for err in res["errors"]}
        self.assertIn("runtime_packet_placeholder_unfilled", codes, res)
        # 专门确认 environment.description 与 mock_rationale 占位符都被拦下
        paths = {err.get("path") for err in res["errors"] if err["code"] == "runtime_packet_placeholder_unfilled"}
        self.assertIn("environment.description", paths)
        self.assertIn("environment.mock_rationale", paths)
        self.assertIn("data[0].input", paths)

        # 替换全部占位符并包含合法尖括号（HTML/泛型）时必须放行
        pkt = json.loads(pkt_path.read_text(encoding="utf-8"))
        pkt["environment"] = {
            "description": "Windows 11 Python 3.12 local API server for real boundary roundtrip",
            "start_command": "python -m api.server --port 8080",
            "data_setup": "Clean temp database with default config factory output",
            "mock": False,
        }
        pkt["flows"][0] = {
            "name": "default-config-roundtrip",
            "steps": ["Generate default config and send through HTTP adapter to /start"],
            "expected": "Server starts cleanly and returns effective timeout 60",
            "observed": "<div>HTTP 200 OK</div> returned effectiveConfig.timeout=60 and status=running",
            "evidence_refs": ["evidence/run.log"],
        }
        for state in pkt["states"]:
            state["expected"] = f"State {state['name']} responds with explicit status code"
            state["observed"] = f"Observed concrete response for state {state['name']} with <div>badge</div>"
        for item in pkt["data"]:
            item["input"] = f"Producer output payload for {item['scenario']} scenario"
            item["expected"] = f"Expected concrete schema validation for {item['scenario']}"
            item["observed"] = f"Observed Result<T> response for {item['scenario']} matching contract"
        pkt["ui"] = {"applicable": False, "reason": "API service endpoint has no visual interface to render"}
        pkt["probes"][0]["result"] = "Boundary probe sent missing field payload and received structured 400 error"
        pkt["no_defect_rationale"] = "Ran full default config roundtrip, invalid input, auth error, and boundary probes with zero defects observed."
        pkt["iterations"][0]["summary"] = "Pass 1 completed all API contract and boundary roundtrip checks cleanly"
        pkt["conclusion"] = "API service passed real producer-to-consumer boundary verification without regressions"
        pkt_path.write_text(json.dumps(pkt, ensure_ascii=False, indent=2), encoding="utf-8")
        ok = self.run_cli(
            "runtime", "check", "--target", str(self.project),
            "--packet", created["packet_ref"],
        )
        self.assertEqual(ok["status"], "passed", ok)


class PlanContractHardeningTest(HarnessTestBase):
    def test_plan_selection_contract_rejects_removed_required_field_and_placeholder_content(self) -> None:
        selection = self.run_cli(
            "plan", "select", "--target", str(self.project),
            "--level", "brief", "--profile", "general",
        )
        tampered = {
            k: v for k, v in selection.items()
            if k not in ("selection_ref", "selection_cached", "content_template", "selection_warnings", "knowledge_hint")
        }
        tampered["fields"] = [f for f in tampered["fields"] if f["id"] != "acceptance"]
        unsigned = {k: v for k, v in tampered.items() if k != "selection_fingerprint"}
        tampered["selection_fingerprint"] = "sha256:" + hashlib.sha256(
            json.dumps(unsigned, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        tampered_sel = self.write_json(".docs-harness/inputs/tampered-remove-req.json", tampered)
        minimal_content = self.write_json(
            ".docs-harness/inputs/missing-acc-content.json",
            {
                "title": "精简方案",
                "key_symbols": ["PlanCheck", "validate_selection"],
                "objective": "测试删除必填字段是否被拦",
                "scope": ["scripts/plan_selection.py"],
                "steps": ["校验合同一致性"],
                "constraints_and_pitfalls": "不改 schema_version",
            },
        )
        res = self.run_cli(
            "plan", "create", "--target", str(self.project),
            "--selection", str(tampered_sel), "--content", str(minimal_content),
            "--output", "docs/plans/tampered-remove-req.json", expected=2,
        )
        self.assertEqual(res["code"], "invalid_plan_selection")

        valid_sel = self.write_json(".docs-harness/inputs/valid-brief-sel.json", selection)
        tbd_content = self.write_json(
            ".docs-harness/inputs/tbd-content.json",
            {
                "title": "占位词测试",
                "key_symbols": ["PlanCheck", "validate_selection"],
                "objective": "TBD",
                "scope": False,
                "steps": ["具体步骤"],
                "constraints_and_pitfalls": "无特殊陷阱",
                "acceptance": ["pytest -q"],
            },
        )
        bad_content = self.run_cli(
            "plan", "create", "--target", str(self.project),
            "--selection", str(valid_sel), "--content", str(tbd_content),
            "--output", "docs/plans/tbd-plan.json", expected=2,
        )
        self.assertEqual(bad_content["code"], "invalid_plan_content")


class PendingChallengeIdentityTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name).resolve()
        self.repo = self.tmp_dir / "repo"
        self.repo.mkdir()
        self.attest = self.tmp_dir / "state" / "attestations.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_pending_challenge_is_bound_to_plan_identity_and_event(self) -> None:
        plan_a = self.repo / "docs" / "plans" / "plan-a.md"
        plan_b = self.repo / "docs" / "plans" / "plan-b.md"
        plan_a.parent.mkdir(parents=True, exist_ok=True)
        plan_a.write_text("# Plan A v1\n", encoding="utf-8")
        plan_b.write_text("# Plan B v1\n", encoding="utf-8")

        tpath = self.tmp_dir / "identity_t1.jsonl"
        entries = [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "输出方案 A"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "cat <<'EOF' > docs/plans/plan-a.md\n# Plan A v1\nEOF"})}},
        ]
        tpath.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in entries) + "\n", encoding="utf-8")

        def make_pre(target: Path) -> dict:
            return {
                "hook_event_name": "PreToolUse",
                "session_id": "worker-identity-1",
                "turn_id": "turn-1",
                "cwd": str(self.repo),
                "transcript_path": str(tpath),
                "tool_name": "exec_command",
                "tool_input": {
                    "cmd": (
                        "orca orchestration send --from orca_session_id:w1 --type worker_done "
                        f"--report-path '{target}' --body 'done' --outcome succeeded"
                    )
                },
            }

        r_a1 = evaluate_pre_tool_use(make_pre(plan_a), attestation_path=self.attest)
        self.assertEqual(r_a1["hookSpecificOutput"]["permissionDecision"], "deny")

        r_b1 = evaluate_pre_tool_use(make_pre(plan_b), attestation_path=self.attest)
        self.assertEqual(r_b1["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(verify_plan_paths([plan_b], store_path=self.attest)["verified"], [])

        plan_b.write_text("# Plan B v1 (reviewed)\n", encoding="utf-8")
        r_b2 = evaluate_pre_tool_use(make_pre(plan_b), attestation_path=self.attest)
        self.assertEqual(r_b2, {})
        self.assertEqual(len(verify_plan_paths([plan_b], store_path=self.attest)["verified"]), 1)

        record_pending_challenge("sess1", "turn9", [plan_a], event="Stop", store_path=self.attest)
        self.assertIsNone(
            consume_pending_challenge("sess1", "turn9", event="PreToolUse", target_paths=[plan_a], store_path=self.attest)
        )
        self.assertIsNotNone(
            consume_pending_challenge("sess1", "turn9", event="Stop", target_paths=[plan_a], store_path=self.attest)
        )


if __name__ == "__main__":
    unittest.main()
