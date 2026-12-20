"""Build a real two-viewport packet with the trusted Harness test helpers."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(sys.argv[1]) / "tests"))
from test_image_probe import _make_png, _rich_card_pixel
from test_runtime_check import RuntimeCheckTest

fixture = RuntimeCheckTest()
fixture.project = Path(sys.argv[2])
packet = fixture.ui_packet()
packet["ui"]["visual_review"] = fixture.valid_visual_review()
fixture.write_packet("docs/runtime-verification/ui-smoke/packet.json", packet, {
    "desktop.png": _make_png(1440, 900, _rich_card_pixel),
    "mobile.png": _make_png(390, 844, _rich_card_pixel),
})
