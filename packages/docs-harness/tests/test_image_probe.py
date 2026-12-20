"""确定性本地图片体检（image_probe / runtime inspect / runtime check 真图门禁）全边界测试。"""

from __future__ import annotations

import struct
import subprocess
import sys
import unittest
import zlib
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from harness_test_base import HarnessTestBase  # noqa: E402
from image_probe import inspect_image_file, read_image_header  # noqa: E402
from test_runtime_check import RuntimeCheckTest  # noqa: E402


def _make_png(width: int, height: int, fill_fn, *, rgba: bool = False) -> bytes:
    """纯标准库构造真实 RGB/RGBA PNG（零外部依赖）。"""
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        for x in range(width):
            px = fill_fn(x, y, width, height)
            rows.extend(v & 0xFF for v in (px if rgba else px[:3]))

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    color_type = 6 if rgba else 2
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    raw = zlib.compress(bytes(rows), level=1)
    chunks = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", raw)
    if len(chunks) < 1180:
        chunks += chunk(b"tEXt", b"padding-chunk" * 100)
    return chunks + chunk(b"IEND", b"")


def _rich_card_pixel(x: int, y: int, w: int, h: int) -> tuple[int, int, int]:
    if int(w * 0.15) <= x <= int(w * 0.85) and int(h * 0.18) <= y <= int(h * 0.82):
        return (32, 30, 28) if (x + y) % 5 < 2 else (181, 43, 33)
    return (244, 239, 230)


def _tight_bottom_pixel(x: int, y: int, w: int, h: int) -> tuple[int, int, int]:
    if int(w * 0.2) <= x <= int(w * 0.8) and int(h * 0.2) <= y <= h - 2:
        return (26, 25, 23)
    return (244, 239, 230)


def _single_corner_bleed_pixel(x: int, y: int, w: int, h: int) -> tuple[int, int, int]:
    """主体冲进右下角（破坏 1 角背景），其余 3 角仍为暖纸底色。"""
    if x >= int(w * 0.55) and y >= int(h * 0.55):
        return (181, 43, 33)
    return (244, 239, 230)


def _edge_leak_pixel(border_px: int):
    def _fill(x: int, y: int, w: int, h: int) -> tuple[int, int, int]:
        if x >= w - border_px:
            return (5, 5, 5)
        return _rich_card_pixel(x, y, w, h)
    return _fill


class ImageProbeAndInspectTest(HarnessTestBase):
    write_evidence = RuntimeCheckTest.write_evidence
    write_packet = RuntimeCheckTest.write_packet
    base_packet = RuntimeCheckTest.base_packet
    state = RuntimeCheckTest.state
    data = RuntimeCheckTest.data
    ui_packet = RuntimeCheckTest.ui_packet
    assert_rejected = RuntimeCheckTest.assert_rejected

    def _write_img(self, relative: str, payload: bytes) -> Path:
        path = self.project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        return path

    def test_header_parsers_handle_large_jpeg_and_malformed_webp(self) -> None:
        # >64KB EXIF/ICC JPEG must stream-skip APP segments and resolve dimensions cleanly
        app1 = b"\xff\xe1" + struct.pack(">H", 65535) + b"\x00" * 65533
        app2 = b"\xff\xe2" + struct.pack(">H", 10002) + b"\x00" * 10000
        sof0 = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, 900, 1440, 1) + b"\x01\x11\x00"
        big_jpg = self._write_img("evidence/big-exif.jpg", b"\xff\xd8" + app1 + app2 + sof0 + b"\xff\xd9")
        self.assertEqual(read_image_header(big_jpg), ("jpeg", (1440, 900)))

        # Malformed WebP VP8 with 0x0 must return None (never ZeroDivisionError)
        bad_vp8 = self._write_img(
            "evidence/bad-vp8.webp",
            b"RIFF" + struct.pack("<I", 22) + b"WEBPVP8 " + struct.pack("<I", 10) + b"\x00\x00\x00\x9d\x01\x2a\x00\x00\x00\x00",
        )
        self.assertEqual(read_image_header(bad_vp8), ("unknown", None))
        rep = inspect_image_file(bad_vp8, expected_size="200x100")
        self.assertFalse(rep["valid_header"])

        # Minimal 25-byte VP8L (width=320, height=240)
        bits = (319 & 0x3FFF) | ((239 & 0x3FFF) << 14)
        vp8l = self._write_img(
            "evidence/mini.webp",
            b"RIFF" + struct.pack("<I", 17) + b"WEBPVP8L" + struct.pack("<I", 5) + b"\x2f" + struct.pack("<I", bits),
        )
        self.assertEqual(read_image_header(vp8l), ("webp", (320, 240)))

    def test_runtime_inspect_passes_valid_images_and_validates_flags_and_paths(self) -> None:
        full_png = _make_png(200, 80, _rich_card_pixel)
        thumb_png = _make_png(100, 40, _rich_card_pixel)
        self._write_img("evidence/full.png", full_png)
        self._write_img("evidence/thumb.png", thumb_png)

        ok = self.run_cli(
            "runtime", "inspect",
            "--target", str(self.project),
            "--image", "evidence/full.png",
            "--image", "evidence/thumb.png",
            "--expected-size", "200x80",
            "--expected-size", "100x40",
            "--check-bleed",
        )
        self.assertEqual(ok["status"], "passed", ok)
        self.assertEqual(ok["errors"], [])
        self.assertEqual(ok["warnings"], [])

        # Duplicate & orientation mismatch
        self._write_img("evidence/dup.png", full_png)
        dup = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/full.png", "--image", "evidence/dup.png", expected=2,
        )
        self.assertTrue(any(e["code"] == "duplicate_image" for e in dup["errors"]))

        mismatch = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/full.png", "--expected-size", "80x200", expected=2,
        )
        self.assertTrue(any("方向翻转" in e["message"] for e in mismatch["errors"]))

        # Fixed-frame cover/asset (--check-bleed) strictly rejects square/portrait aspect mismatch
        self._write_img("evidence/square.png", _make_png(200, 200, _rich_card_pixel))
        sq_fail = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/square.png", "--expected-size", "200x80", "--check-bleed", expected=2,
        )
        self.assertTrue(any(e["code"] == "dimension_mismatch" for e in sq_fail["errors"]), sq_fail)
        # Non-DPR portrait image (160x400) must not masquerade as 200x80 even without --check-bleed
        self._write_img("evidence/portrait-sneak.png", _make_png(160, 400, _rich_card_pixel))
        sneak_fail = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/portrait-sneak.png", "--expected-size", "200x80", expected=2,
        )
        self.assertTrue(any(e["code"] == "dimension_mismatch" for e in sneak_fail["errors"]), sneak_fail)

        # Invalid expected-size, extra expected-size, traversal path, missing --image, bad flag
        bad_sz = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/full.png", "--expected-size", "1600*640", expected=2,
        )
        self.assertEqual(bad_sz["code"], "runtime_inspect_invalid")
        extra_sz = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "evidence/full.png", "--expected-size", "200x80", "--expected-size", "100x40", expected=2,
        )
        self.assertEqual(extra_sz["code"], "runtime_inspect_invalid")
        escaped = self.run_cli(
            "runtime", "inspect", "--target", str(self.project),
            "--image", "../outside.png", expected=2,
        )
        self.assertTrue(any(e["code"] == "image_outside_target" for e in escaped["errors"]))
        self.assertEqual(
            self.run_cli("runtime", "inspect", "--target", str(self.project), expected=2)["code"],
            "runtime_inspect_missing_images",
        )
        self.assertEqual(
            self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", "evidence/full.png", "--packet", "x.json", expected=2)["code"],
            "unsupported_flag",
        )

    def test_pixel_probe_rgba_edge_bleed_blank_and_fallback(self) -> None:
        blank_path = self._write_img("evidence/blank.png", _make_png(120, 80, lambda *_: (255, 255, 255)))
        # Pure stdlib header & graceful degradation without Pillow
        self.assertEqual(read_image_header(blank_path), ("png", (120, 80)))
        with mock.patch.dict(sys.modules, {"PIL": None, "PIL.Image": None}):
            degraded = inspect_image_file(blank_path, expected_size="120x80")
            self.assertTrue(degraded["valid_header"])
            self.assertEqual(degraded["pixel_probe"], "header_only")
            self.assertEqual(degraded["issues"], [])

        try:
            import PIL  # noqa: F401
        except ImportError:
            self.skipTest("Pillow not installed")

        # 1. RGBA transparent black icon MUST PASS; fully transparent waste image MUST FAIL
        self._write_img(
            "evidence/black-icon.png",
            _make_png(120, 120, lambda x, y, w, h: (0, 0, 0, 255) if 30 <= x <= 90 and 30 <= y <= 90 else (0, 0, 0, 0), rgba=True),
        )
        self._write_img(
            "evidence/empty-alpha.png",
            _make_png(120, 120, lambda x, y, w, h: ((x * 7) % 255, (y * 11) % 255, 80, 0), rgba=True),
        )
        icon_ok = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", "evidence/black-icon.png", "--check-bleed")
        self.assertEqual(icon_ok["status"], "passed", icon_ok)
        self.assertEqual(icon_ok["warnings"], [], icon_ok)
        alpha_fail = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", "evidence/empty-alpha.png", expected=2)
        self.assertTrue(any(e["code"] == "blank_or_solid" for e in alpha_fail["errors"]), alpha_fail)

        # 2. Even-height white image with 1px light border still caught via quantized mode color
        self._write_img(
            "evidence/white-1px-border.png",
            _make_png(200, 80, lambda x, y, w, h: (220, 220, 220) if x == 0 else (255, 255, 255)),
        )
        border_blank = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", "evidence/white-1px-border.png", expected=2)
        self.assertTrue(any(e["code"] == "blank_or_solid" for e in border_blank["errors"]), border_blank)

        # 3. Native-res edge leak catches 1px and 5px borders even on >400px image
        self._write_img("evidence/hi-leak-1px.png", _make_png(800, 320, _edge_leak_pixel(1)))
        self._write_img("evidence/hi-leak-5px.png", _make_png(800, 320, _edge_leak_pixel(5)))
        for name in ("evidence/hi-leak-1px.png", "evidence/hi-leak-5px.png"):
            leak_res = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", name)
            self.assertTrue(any(w["code"] == "edge_leak_or_seam" for w in leak_res["warnings"]), (name, leak_res))

        # 4. Tight bottom bleed & single-corner bleed detected; 1 single stray dust dot ignored
        self._write_img("evidence/tight.png", _make_png(160, 80, _tight_bottom_pixel))
        self._write_img("evidence/corner-bleed.png", _make_png(160, 80, _single_corner_bleed_pixel))
        self._write_img(
            "evidence/dust-dot.png",
            _make_png(160, 80, lambda x, y, w, h: (120, 120, 120) if (x == 80 and y == 79) else _rich_card_pixel(x, y, w, h)),
        )
        for name in ("evidence/tight.png", "evidence/corner-bleed.png"):
            res = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", name, "--check-bleed")
            self.assertTrue(any(w["code"] == "tight_bleed" for w in res["warnings"]), (name, res))
        dust = self.run_cli("runtime", "inspect", "--target", str(self.project), "--image", "evidence/dust-dot.png", "--check-bleed")
        self.assertEqual(dust["warnings"], [], dust)

    def test_runtime_check_real_image_gates_fullpage_multi_image_corrupt_and_legacy(self) -> None:
        packet = self.ui_packet("real-img-gate")
        packet["ui"]["viewports"] = [
            {"name": "desktop", "size": "200x120", "evidence_refs": ["evidence/desktop.png", "evidence/modal.png"]},
            {"name": "mobile", "size": "120x200", "evidence_refs": ["evidence/mobile.png"]},
        ]
        packet["ui"]["evidence_refs"] = ["evidence/desktop.png", "evidence/modal.png", "evidence/mobile.png"]

        # Full-page tall screenshot (200x480) + smaller secondary modal image (120x100) must PASS
        rel = self.write_packet(
            "docs/runtime-verification/real-img-gate/packet.json",
            packet,
            {
                "desktop.png": _make_png(200, 480, _rich_card_pixel),
                "modal.png": _make_png(120, 100, _rich_card_pixel),
                "mobile.png": _make_png(120, 200, _rich_card_pixel),
            },
        )
        ok = self.run_cli("runtime", "check", "--target", str(self.project), "--packet", rel)
        self.assertEqual(ok["status"], "passed", ok)

        # Swapped portrait image in landscape primary slot is rejected
        self.write_evidence(Path(rel).parent, "evidence/desktop.png", _make_png(120, 200, _rich_card_pixel))
        self.assert_rejected(rel, "runtime_ui_viewport_size_mismatch")

        # Committed untouched legacy packet downgrades new pixel errors to warnings (zero-migration compatibility)
        subprocess.run(["git", "-C", str(self.project), "init", "-q"], check=True)
        subprocess.run(["git", "-C", str(self.project), "config", "user.email", "t@t.com"], check=True)
        subprocess.run(["git", "-C", str(self.project), "config", "user.name", "t"], check=True)
        subprocess.run(["git", "-C", str(self.project), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.project), "commit", "-q", "-m", "legacy"], check=True)
        legacy_ok = self.run_cli("runtime", "check", "--target", str(self.project), "--packet", rel)
        self.assertEqual(legacy_ok["status"], "passed", legacy_ok)
        self.assertTrue(any(w["code"] == "runtime_ui_viewport_size_mismatch" for w in legacy_ok["warnings"]), legacy_ok)

        try:
            import PIL  # noqa: F401
        except ImportError:
            return
        # Replacing ONLY an evidence image (without touching packet.json) MUST immediately re-enable hard image errors
        valid_png = _make_png(200, 120, _rich_card_pixel)
        self.write_evidence(Path(rel).parent, "evidence/desktop.png", valid_png[:40] + b"\x00" * 1200)
        self.assert_rejected(rel, "runtime_ui_image_corrupt")

        self.write_evidence(Path(rel).parent, "evidence/desktop.png", _make_png(200, 120, lambda *_: (255, 255, 255)))
        self.assert_rejected(rel, "runtime_ui_image_blank")


if __name__ == "__main__":
    unittest.main()
