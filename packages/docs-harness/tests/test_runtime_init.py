"""运行态证据包骨架生成（runtime init）、mobile_ui、同尺寸分主题与 C 级局部 UI 校验测试。"""

from __future__ import annotations

import copy
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness_test_base import HarnessTestBase
from test_runtime_check import RuntimeCheckTest


class RuntimeInitAndMobileUiTest(HarnessTestBase):
    write_evidence = RuntimeCheckTest.write_evidence
    write_packet = RuntimeCheckTest.write_packet
    base_packet = RuntimeCheckTest.base_packet
    state = RuntimeCheckTest.state
    data = RuntimeCheckTest.data
    ui_packet = RuntimeCheckTest.ui_packet
    ui_images = RuntimeCheckTest.ui_images
    assert_rejected = RuntimeCheckTest.assert_rejected

    def read_packet(self, relative: str) -> dict:
        return json.loads((self.project / relative).read_text(encoding="utf-8"))

    def test_runtime_init_mobile_ui_complex_mock_passes_on_first_check(self) -> None:
        created = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-ui",
            "--surface", "mobile_ui",
            "--risk", "complex",
            "--mock",
        )
        self.assertEqual(created["status"], "created")
        self.assertEqual(created["packet_ref"], "docs/runtime-verification/demo-ui/packet.json")
        self.assertEqual(created["style_profile"], "mobile_adaptive")
        self.assertEqual(created["design_brief_ref"], ".docs-harness/inputs/demo-ui-frontend-design-brief.md")
        self.assertEqual(created["visual_review_prompt_ref"], ".docs-harness/inputs/demo-ui-visual-director-prompt.md")
        self.assertEqual(created["prototype_review_prompt_ref"], ".docs-harness/inputs/demo-ui-prototype-review-prompt.md")
        self.assertTrue((self.project / "docs/runtime-verification/demo-ui/evidence").is_dir())
        self.assertTrue((self.project / created["design_brief_ref"]).is_file())
        brief_text = (self.project / created["design_brief_ref"]).read_text(encoding="utf-8")
        self.assertIn("demo-ui-prototype-review-prompt.md", brief_text)
        self.assertIn("严禁未审先交粗糙初稿给用户", brief_text)
        self.assertIn("等大等重卡片墙平铺", brief_text)
        self.assertIn("伴生评审文档", brief_text)
        proto_prompt_file = self.project / created["prototype_review_prompt_ref"]
        self.assertTrue(proto_prompt_file.is_file())
        proto_prompt_text = proto_prompt_file.read_text(encoding="utf-8")
        for needle in (
            ".docs-harness/views/demo-ui-prototype.html",
            ".docs-harness/views/demo-ui-prototype-shots/viewport-1.png",
            ".docs-harness/views/demo-ui-prototype-shots/viewport-2.png",
            "严禁未审先交粗糙初稿给用户",
            "原型交付红线",
            "把设计解释/免责废话塞进页面 DOM",
            "全页等权卡片平铺失焦",
        ):
            self.assertIn(needle, proto_prompt_text)
        prompt_file = self.project / created["visual_review_prompt_ref"]
        self.assertTrue(prompt_file.is_file())
        prompt_text = prompt_file.read_text(encoding="utf-8")
        for needle in (
            "产品视觉总监",
            "mobile_adaptive",
            "docs/runtime-verification/demo-ui/evidence/viewport-1.png",
            "docs/runtime-verification/demo-ui/evidence/viewport-2.png",
            "screenshot_observations",
            "dimension_checks",
            "token_compliance",
            "hierarchy",
            "等大等重卡片墙平铺",
            "解释性/防御性文案墙",
            "responsive",
            "二审/三审增量复核铁律",
            "仅重读本轮明确列出的已修改截图",
        ):
            self.assertIn(needle, prompt_text)
        # 确认增量复核条款位于分割线之下（实际发送给视觉总监的正文内）
        body_after_sep = prompt_text.split("---", 1)[1]
        self.assertIn("仅重读本轮明确列出的已修改截图", body_after_sep)

        dup = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-ui",
            "--surface", "mobile_ui",
            "--risk", "complex",
            expected=2,
        )
        self.assertEqual(dup["code"], "runtime_packet_exists")

        packet = self.read_packet(created["packet_ref"])
        self.assertEqual(packet["surface"], "mobile_ui")
        self.assertTrue(packet["environment"]["mock"])
        self.assertIn("mock_rationale", packet["environment"])
        self.assertIn("mock_limitations", packet["environment"])

        packet["environment"].update({
            "description": "Android 14 headless emulator Pixel 7, Flutter 3.24 test build",
            "start_command": "flutter test integration_test/home_flow_test.dart",
            "data_setup": "Seeded local fixture repository with 5 sample chat sessions",
            "mock_rationale": "Backend inference service is stubbed locally because this task only changes home screen UI.",
            "mock_limitations": "Mocked backend cannot verify real network jitter, TLS handshakes, or cloud rate limits.",
        })
        for idx, flow in enumerate(packet["flows"], start=1):
            flow["name"] = f"mobile-flow-{idx}"
            flow["steps"] = [f"launch home screen for flow {idx}", f"tap session item {idx} and inspect layout"]
            flow["expected"] = f"session card {idx} opens detail header cleanly"
            flow["observed"] = f"detail header rendered in 120ms for session {idx} without truncation or jank"
        for state in packet["states"]:
            name = state["name"]
            state["expected"] = f"screen renders {name} state clearly for mobile users"
            state["observed"] = f"observed {name} banner and primary action rendered properly on 411x914 viewport"
        for item in packet["data"]:
            sc = item["scenario"]
            item["input"] = f"fixture payload for {sc} mobile case"
            item["expected"] = f"list handles {sc} payload safely"
            item["observed"] = f"UI displayed {sc} payload with clean wrapping and zero overflow pixels"
        for group, checks in (
            ("visual_checks", packet["ui"]["visual_checks"]),
            ("interaction_checks", packet["ui"]["interaction_checks"]),
            ("copy_checks", packet["ui"]["copy_checks"]),
            ("accessibility_checks", packet["ui"]["accessibility_checks"]),
        ):
            for key in list(checks):
                checks[key] = f"Verified {group}.{key} on 411x914 and 320x914 mobile screenshots with concrete layout metrics"
        for idx, probe in enumerate(packet["probes"], start=1):
            probe["result"] = f"Probe {idx} triggered expected guard and recovered cleanly after retry action"
        packet["no_defect_rationale"] = "Exercised both invalid payload and recovery probes across 411x914 and 320x914 viewports with zero layout clipping or crashes."
        packet["iterations"][0]["summary"] = "Pass 1 verified all mobile flows, states, data scenarios, and both viewports cleanly."
        packet["conclusion"] = "Mobile UI flows, states, data scenarios, and dual viewports passed local runtime verification cleanly."

        # Unfilled visual_review skeleton placeholders must be rejected before director review is recorded
        self.write_packet(
            created["packet_ref"],
            packet,
            {
                "viewport-1.png": b"mobile-vp-1" + b"a" * 2048,
                "viewport-2.png": b"mobile-vp-2" + b"b" * 2048,
            },
        )
        self.assert_rejected(created["packet_ref"], "runtime_packet_placeholder_unfilled")

        packet["ui"]["visual_review"] = {
            "reviewer": "product_visual_director_subagent",
            "verdict": "approved",
            "style_profile": "mobile_adaptive",
            "reviewed_screenshots": ["evidence/viewport-1.png", "evidence/viewport-2.png"],
            "screenshot_observations": {
                "evidence/viewport-1.png": "411x914 light home screen displays top title bar, 5 session cards, and bottom floating New Chat button",
                "evidence/viewport-2.png": "320x914 narrow screen wraps session subtitles cleanly to two lines while keeping bottom CTA visible",
            },
            "dimension_checks": {
                "hierarchy": "Floating primary New Chat button stands out clearly against neutral session list cards",
                "spacing": "16px horizontal margin and 12px inter-card spacing keep icons and titles cleanly aligned",
                "contrast": "Primary dark text and timestamp labels maintain sharp legibility on light card surfaces",
                "interaction": "Pressed card ripple, loading shimmer, and empty-list Start Chat action give clear feedback",
                "copy": "All titles, empty hints, and retry messages use plain consumer wording without error codes",
                "responsive": "320x914 narrow viewport shows zero text clipping, button collision, or horizontal scroll overflow",
            },
            "token_compliance": "Verified mobile_adaptive thumb zone rules and consistent app theme color/radius/spacing variables",
            "findings": [
                "P2: 411x914 and 320x914 mobile screenshots pass all six visual director rubric dimensions cleanly",
            ],
        }
        self.write_json(created["packet_ref"], packet)
        res = self.run_cli("runtime", "check", "--target", str(self.project), "--packet", created["packet_ref"])
        self.assertEqual(res["status"], "passed", res)
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["warnings"], [])

        forced = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-ui",
            "--surface", "mobile_ui",
            "--risk", "complex",
            "--force",
        )
        self.assertEqual(forced["status"], "created")
        self.assertTrue((self.project / created["packet_ref"]).is_file())

    def test_mobile_ui_triggers_full_ui_validation(self) -> None:
        packet = self.ui_packet("mobile-full")
        packet["surface"] = "mobile_ui"
        packet["ui"]["viewports"] = [
            {"name": "default-light", "size": "411x914", "theme": "light", "evidence_refs": ["evidence/desktop.png"]},
        ]
        rel = self.write_packet("docs/runtime-verification/mobile-full/packet.json", packet, self.ui_images())
        self.assert_rejected(rel, "runtime_ui_viewports")

    def test_same_size_different_theme_viewports_rules(self) -> None:
        # 411x914 (light) + 411x914 (dark) + 320x914 (light) => passes
        packet = self.ui_packet("mobile-themes")
        packet["surface"] = "mobile_ui"
        packet["ui"]["viewports"] = [
            {"name": "default-light", "size": "411x914", "theme": "light", "evidence_refs": ["evidence/desktop.png"]},
            {"name": "default-dark", "size": "411x914", "theme": "dark", "evidence_refs": ["evidence/extra.png"]},
            {"name": "narrow-light", "size": "320x914", "theme": "light", "evidence_refs": ["evidence/mobile.png"]},
        ]
        packet["ui"]["evidence_refs"] = ["evidence/desktop.png", "evidence/extra.png", "evidence/mobile.png"]
        rel = self.write_packet("docs/runtime-verification/mobile-themes/packet.json", packet, self.ui_images())
        ok = self.run_cli("runtime", "check", "--target", str(self.project), "--packet", rel)
        self.assertEqual(ok["status"], "passed", ok)
        self.assertEqual(ok["checked"]["viewports"], 3)

        # Only 411x914 (light) + 411x914 (dark) => 1 distinct size => rejected
        single_size = copy.deepcopy(packet)
        single_size["task"] = "mobile-one-size"
        single_size["ui"]["viewports"] = packet["ui"]["viewports"][:2]
        single_size["ui"]["evidence_refs"] = ["evidence/desktop.png", "evidence/extra.png"]
        rel2 = self.write_packet("docs/runtime-verification/mobile-one-size/packet.json", single_size, self.ui_images())
        self.assert_rejected(rel2, "runtime_ui_viewport_duplicate")

        # Same size mixing unthemed + themed => rejected
        mixed = copy.deepcopy(packet)
        mixed["task"] = "mobile-mixed-theme"
        mixed["ui"]["viewports"][1] = {"name": "default-other", "size": "411x914", "evidence_refs": ["evidence/extra.png"]}
        rel3 = self.write_packet("docs/runtime-verification/mobile-mixed-theme/packet.json", mixed, self.ui_images())
        self.assert_rejected(rel3, "runtime_ui_viewport_duplicate")

        # Invalid theme enum => rejected
        bad_theme = copy.deepcopy(packet)
        bad_theme["task"] = "mobile-bad-theme"
        bad_theme["ui"]["viewports"][0]["theme"] = "sepia"
        rel4 = self.write_packet("docs/runtime-verification/mobile-bad-theme/packet.json", bad_theme, self.ui_images())
        self.assert_rejected(rel4, "runtime_ui_viewport_theme")

    def test_simple_ui_local_packet_passes_and_rejects_acceptance_ref(self) -> None:
        created = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-minor",
            "--surface", "mobile_ui",
            "--risk", "simple",
        )
        self.assertEqual(created["packet_ref"], ".docs-harness/runtime/demo-minor/packet.json")
        self.assertEqual(created["design_brief_ref"], ".docs-harness/inputs/demo-minor-frontend-design-brief.md")
        self.assertTrue((self.project / created["design_brief_ref"]).is_file())
        self.assertNotIn("visual_review_prompt_ref", created)
        self.assertNotIn("prototype_review_prompt_ref", created)
        packet = self.read_packet(created["packet_ref"])
        self.assertNotIn("visual_review", packet["ui"])
        self.assertEqual(len(packet["ui"]["viewports"]), 1)
        self.assertIn("visual_checks", packet["ui"])
        self.assertIn("copy_checks", packet["ui"])
        self.assertNotIn("interaction_checks", packet["ui"])

        packet["environment"].update({
            "description": "Android 14 headless widget test harness with golden snapshot capture",
            "start_command": "flutter test test/widgets/status_row_test.dart",
            "data_setup": "Single fixture status item with normal and error badge states",
        })
        packet["flows"][0].update({
            "name": "status-row-alignment",
            "steps": ["render status row widget with updated copy and capture golden"],
            "expected": "status icon aligns vertically with badge text",
            "observed": "icon and label shared 20px vertical centerline in captured widget snapshot",
        })
        for state in packet["states"]:
            state["expected"] = f"status row renders {state['name']} copy cleanly"
            state["observed"] = f"verified {state['name']} badge text and alignment in widget snapshot"
        for item in packet["data"]:
            item["input"] = f"widget fixture for {item['scenario']}"
            item["expected"] = f"status row displays {item['scenario']} text"
            item["observed"] = f"captured widget rendered {item['scenario']} label without clipping"
        for group in ("visual_checks", "copy_checks"):
            for key in list(packet["ui"][group]):
                packet["ui"][group][key] = f"Verified minor UI tweak {group}.{key} in 411x914 widget screenshot"
        packet["probes"][0]["result"] = "Long translated badge text truncated with ellipsis and did not push trailing icon off-screen"
        packet["no_defect_rationale"] = "Checked normal, error, and long-copy states in widget screenshot; alignment and copy matched specification with zero regressions."
        packet["iterations"][0]["summary"] = "Pass 1 verified updated status row alignment and copy in headless widget test."
        packet["conclusion"] = "Minor C-level mobile UI alignment and copy adjustment passed lightweight local verification."

        self.write_packet(
            created["packet_ref"],
            packet,
            {"viewport-1.png": b"minor-widget" + b"w" * 2048},
        )
        ok = self.run_cli("runtime", "check", "--target", str(self.project), "--packet", created["packet_ref"])
        self.assertEqual(ok["status"], "passed", ok)
        self.assertEqual(ok["root_kind"], "local")
        self.assertEqual(ok["errors"], [])

        # Simple UI with acceptance_ref is rejected by both init and check
        init_rejected = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-linked",
            "--surface", "mobile_ui",
            "--risk", "simple",
            "--acceptance-ref", "docs/acceptance/ui-acc.json",
            expected=2,
        )
        self.assertEqual(init_rejected["code"], "runtime_packet_risk_invalid")

        packet["acceptance_ref"] = "docs/acceptance/ui-acc.json"
        self.write_json(created["packet_ref"], packet)
        self.assert_rejected(created["packet_ref"], "runtime_packet_risk_invalid")

    def test_runtime_cli_rejects_mismatched_action_flags(self) -> None:
        bad_init = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "demo-a",
            "--surface", "cli",
            "--risk", "simple",
            "--packet", ".docs-harness/runtime/demo-a/packet.json",
            expected=2,
        )
        self.assertEqual(bad_init["code"], "unsupported_flag")

        bad_check = self.run_cli(
            "runtime", "check",
            "--target", str(self.project),
            "--packet", ".docs-harness/runtime/demo-a/packet.json",
            "--surface", "cli",
            expected=2,
        )
        self.assertEqual(bad_check["code"], "unsupported_flag")

    def test_style_profiles_auto_detection_token_probe_and_cover_editorial(self) -> None:
        # Seed project design tokens + ignored noise to verify bounded token probe
        (self.project / "tailwind.config.ts").write_text("export default { theme: {} }\n", encoding="utf-8")
        (self.project / "src/styles").mkdir(parents=True)
        (self.project / "src/styles/tokens.css").write_text(":root { --color-brand: #0f172a; }\n", encoding="utf-8")
        (self.project / "src/styles/globals.css").write_text(":root { --radius-card: 12px; }\n", encoding="utf-8")
        (self.project / "node_modules/pkg").mkdir(parents=True)
        (self.project / "node_modules/pkg/tokens.css").write_text(":root { --ignored: 1; }\n", encoding="utf-8")

        # 1. Cover / poster style with token injection into both pre-implementation brief and director prompt
        cover = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "daily-poster",
            "--surface", "web_ui",
            "--risk", "complex",
            "--style", "cover_editorial",
        )
        self.assertEqual(cover["style_profile"], "cover_editorial")
        self.assertIn("tailwind.config.ts", cover["detected_token_files"])
        self.assertIn("src/styles/tokens.css", cover["detected_token_files"])
        self.assertIn("src/styles/globals.css", cover["detected_token_files"])
        self.assertTrue(all("node_modules" not in item for item in cover["detected_token_files"]))

        brief_md = (self.project / cover["design_brief_ref"]).read_text(encoding="utf-8")
        director_md = (self.project / cover["visual_review_prompt_ref"]).read_text(encoding="utf-8")
        for doc in (brief_md, director_md):
            self.assertIn("cover_editorial", doc)
            self.assertIn("src/styles/tokens.css", doc)
            self.assertIn("出血", doc)
        # Visual asset styles get AI prompt guardrails (not web-app loading/prototype boilerplate) and dedicated viewports
        self.assertIn("画芯与排版解耦", brief_md)
        self.assertIn("配角与点缀必须写相对尺码", brief_md)
        self.assertIn("runtime inspect", brief_md)
        self.assertNotIn("加载态、错误恢复态与聚焦/悬停态", brief_md)
        self.assertIn("Model=\"flash\"", director_md)
        self.assertIn("纯看图禁脚本提速铁律", director_md)
        self.assertIn("本地 0.3 秒图片体检摘要", director_md)
        self.assertIn("--expected-size 1600x640 --expected-size 400x160", director_md)
        self.assertIn("send_message", director_md)
        self.assertIn("AI 纯净度与零畸变伪字", director_md)
        cover_packet = self.read_packet(cover["packet_ref"])
        self.assertEqual([vp["name"] for vp in cover_packet["ui"]["viewports"]], ["full-res", "thumb-400"])
        self.assertEqual([vp["size"] for vp in cover_packet["ui"]["viewports"]], ["1600x640", "400x160"])

        # 2. iOS directory auto-detects ios_hig; Android directory auto-detects android_material; desktop -> desktop_native
        (self.project / "ios").mkdir()
        ios_init = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "ios-sheet", "--surface", "mobile_ui", "--risk", "complex",
        )
        self.assertEqual(ios_init["style_profile"], "ios_hig")
        self.assertIn("Apple Human Interface Guidelines", (self.project / ios_init["design_brief_ref"]).read_text(encoding="utf-8"))

        (self.project / "ios").rmdir()
        (self.project / "android").mkdir()
        and_init = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "android-sheet", "--surface", "mobile_ui", "--risk", "complex",
        )
        self.assertEqual(and_init["style_profile"], "android_material")
        self.assertIn("Material Design 3", (self.project / and_init["design_brief_ref"]).read_text(encoding="utf-8"))

        desk_init = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "tray-panel", "--surface", "desktop_ui", "--risk", "complex",
        )
        self.assertEqual(desk_init["style_profile"], "desktop_native")

        illus = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "empty-state-art", "--surface", "web_ui", "--risk", "complex",
            "--style", "illustration_asset",
        )
        self.assertEqual(illus["style_profile"], "illustration_asset")
        illus_brief = (self.project / illus["design_brief_ref"]).read_text(encoding="utf-8")
        illus_prompt = (self.project / illus["visual_review_prompt_ref"]).read_text(encoding="utf-8")
        for doc in (illus_brief, illus_prompt):
            self.assertIn("illustration_asset", doc)
            self.assertIn("硬白底贴片", doc)
            self.assertIn("乱码伪英文字符", doc)
        illus_packet = self.read_packet(illus["packet_ref"])
        self.assertEqual([vp["name"] for vp in illus_packet["ui"]["viewports"]], ["full-light", "compact-dark"])
        self.assertEqual([vp.get("theme") for vp in illus_packet["ui"]["viewports"]], ["light", "dark"])

        # 3. Non-UI surface rejects --style with helpful cover_editorial hint
        non_ui_style = self.run_cli(
            "runtime", "init", "--target", str(self.project),
            "--task", "cli-bad-style", "--surface", "cli", "--risk", "simple",
            "--style", "cover_editorial", expected=2,
        )
        self.assertEqual(non_ui_style["code"], "runtime_init_invalid")
        self.assertIn("cover_editorial", non_ui_style["message"])

    def test_runtime_init_auto_probes_capture_helpers_examples_and_env_vars(self) -> None:
        # 1. Flutter-style subproject capture helper + env-gated test + ignored node_modules noise
        (self.project / "app/test/support").mkdir(parents=True)
        (self.project / "app/test/support/runtime_capture.dart").write_text(
            "import 'dart:io';\nfinal sdk = Platform.environment['FLUTTER_ROOT'];\n",
            encoding="utf-8",
        )
        (self.project / "app/test/plain_unit_test.dart").write_text(
            "void main() {}\n", encoding="utf-8",
        )
        (self.project / "app/test/e2e_flow_test.dart").write_text(
            "import 'support/runtime_capture.dart';\n"
            "final on = Platform.environment['CAPTURE_RUNTIME_EVIDENCE'] == '1';\n",
            encoding="utf-8",
        )
        (self.project / "node_modules/pkg/test").mkdir(parents=True)
        (self.project / "node_modules/pkg/test/runtime_capture.ts").write_text(
            "const x = process.env.CAPTURE_IGNORED;\n", encoding="utf-8",
        )
        (self.project / "scripts/diagnostics").mkdir(parents=True)
        (self.project / "scripts/diagnostics/capture_target.py").write_text(
            "# HID keyboard packet logger\nimport sys\n",
            encoding="utf-8",
        )

        mobile = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "mobile-capture-probe",
            "--surface", "mobile_ui",
            "--risk", "simple",
        )
        setup = mobile["detected_capture_setup"]
        self.assertEqual(setup["helpers"], ["app/test/support/runtime_capture.dart"])
        self.assertEqual(setup["examples"], ["app/test/e2e_flow_test.dart"])
        self.assertEqual(setup["env_vars"], ["CAPTURE_RUNTIME_EVIDENCE"])
        brief_md = (self.project / mobile["design_brief_ref"]).read_text(encoding="utf-8")
        self.assertIn("app/test/support/runtime_capture.dart", brief_md)
        self.assertIn("app/test/e2e_flow_test.dart", brief_md)
        self.assertIn("CAPTURE_RUNTIME_EVIDENCE", brief_md)
        self.assertNotIn("FLUTTER_ROOT", brief_md)
        self.assertNotIn("CAPTURE_IGNORED", brief_md)

        # 2. Playwright-style web project (config + spec calling page.screenshot + process.env)
        (self.project / "playwright.config.ts").write_text("export default {};\n", encoding="utf-8")
        (self.project / "e2e").mkdir(parents=True)
        (self.project / "e2e/home.spec.ts").write_text(
            "const flag = process.env.CAPTURE_WEB_SCREENSHOTS;\n"
            "await page.screenshot({ path: 'out.png' });\n",
            encoding="utf-8",
        )
        web = self.run_cli(
            "runtime", "init",
            "--target", str(self.project),
            "--task", "web-capture-probe",
            "--surface", "web_ui",
            "--risk", "complex",
        )
        web_setup = web["detected_capture_setup"]
        self.assertIn("playwright.config.ts", web_setup["helpers"])
        self.assertIn("e2e/home.spec.ts", web_setup["examples"])
        self.assertIn("CAPTURE_WEB_SCREENSHOTS", web_setup["env_vars"])


if __name__ == "__main__":
    unittest.main()
