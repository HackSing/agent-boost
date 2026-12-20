"""确定性本地截图像素体检（零外部 API 依赖；流式文件头解析 + 可选 Pillow 深度像素探针）。"""

from __future__ import annotations

import hashlib
import math
import os
import re
import struct
from collections import Counter
from pathlib import Path
from typing import Any, Sequence

from runtime_packet import PacketContext

_SIZE_RE = re.compile(r"^(\d{2,5})x(\d{2,5})$")
_MAX_SAMPLE_EDGE = 400
_MAX_JPEG_SEGMENTS = 4096
_BLANK_STD_MAX = 2.5
_BLANK_DOMINANT_MIN = 0.992
_ALPHA_OPAQUE_MIN = 16
_ALPHA_OPAQUE_RATIO_MIN = 0.008
_EDGE_JUMP_WARN = 22.0
_EDGE_UNIFORM_STD = 4.0
_EDGE_INNER_STD_MAX = 18.0
_BG_CORNER_DIFF_MAX = 18.0
_BG_PIXEL_DIFF_MIN = 36
_TIGHT_BLEED_PCT = 3.0
_TIGHT_BOTTOM_PCT = 5.0
_ASPECT_DRIFT_MAX = 0.14


def parse_viewport_size(spec: str | None) -> tuple[int, int] | None:
    if not isinstance(spec, str):
        return None
    match = _SIZE_RE.fullmatch(spec.strip().lower())
    if not match:
        return None
    width, height = int(match.group(1)), int(match.group(2))
    return (width, height) if width > 0 and height > 0 else None


def _read_png_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        width, height = struct.unpack(">II", data[16:24])
        return (width, height) if width > 0 and height > 0 else None
    return None


def _read_gif_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) >= 10 and data[:6] in (b"GIF87a", b"GIF89a"):
        width, height = struct.unpack("<HH", data[6:10])
        return (width, height) if width > 0 and height > 0 else None
    return None


def _read_webp_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 25 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    chunk = data[12:16]
    if chunk == b"VP8X" and len(data) >= 30:
        w = 1 + int.from_bytes(data[24:27], "little")
        h = 1 + int.from_bytes(data[27:30], "little")
        return (w, h) if w > 0 and h > 0 else None
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        raw_w, raw_h = struct.unpack("<HH", data[26:30])
        w, h = raw_w & 0x3FFF, raw_h & 0x3FFF
        return (w, h) if w > 0 and h > 0 else None
    if chunk == b"VP8L" and data[20] == 0x2F:
        bits = struct.unpack("<I", data[21:25])[0]
        w, h = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        return (w, h) if w > 0 and h > 0 else None
    return None


def _read_jpeg_dimensions_stream(handle) -> tuple[int, int] | None:
    handle.seek(2)
    sof_markers = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
    for _ in range(_MAX_JPEG_SEGMENTS):
        prefix = handle.read(1)
        if not prefix or prefix[0] != 0xFF:
            return None
        marker_b = handle.read(1)
        while marker_b == b"\xff":
            marker_b = handle.read(1)
        if not marker_b:
            return None
        marker = marker_b[0]
        if marker in (0xD9, 0xDA):
            return None
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            continue
        length_b = handle.read(2)
        if len(length_b) < 2:
            return None
        seg_len = struct.unpack(">H", length_b)[0]
        if seg_len < 2:
            return None
        if marker in sof_markers:
            if seg_len < 7:
                return None
            sof = handle.read(5)
            if len(sof) < 5:
                return None
            height, width = struct.unpack(">HH", sof[1:5])
            return (width, height) if width > 0 and height > 0 else None
        handle.seek(seg_len - 2, os.SEEK_CUR)
    return None


def read_image_header(path: Path) -> tuple[str, tuple[int, int] | None]:
    try:
        with path.open("rb") as handle:
            head = handle.read(32)
            for fmt, parser in (
                ("png", _read_png_dimensions),
                ("gif", _read_gif_dimensions),
                ("webp", _read_webp_dimensions),
            ):
                dims = parser(head)
                if dims is not None:
                    return fmt, dims
            if len(head) >= 2 and head[:2] == b"\xff\xd8":
                dims = _read_jpeg_dimensions_stream(handle)
                if dims is not None:
                    return "jpeg", dims
    except OSError:
        return "unknown", None
    return "unknown", None


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _check_expected_size(
    width: int,
    height: int,
    expected_size: str | None,
    *,
    allow_tall_page: bool = True,
) -> dict[str, str] | None:
    parsed = parse_viewport_size(expected_size)
    if parsed is None:
        return None
    ew, eh = parsed
    scale_w = width / ew
    nearest_dpr = round(scale_w * 2) / 2
    # 仅交互页面截图兼容同宽/标准 DPR 纵向全页长截图（fullPage=True）；封面/插图固定画幅严格校比例
    if (
        allow_tall_page
        and 0.95 <= scale_w <= 4.5
        and abs(scale_w - nearest_dpr) <= 0.08
        and height >= eh * scale_w * 0.9
    ):
        return None
    actual_ratio = width / height
    expected_ratio = ew / eh
    drift = abs(actual_ratio - expected_ratio) / expected_ratio
    orientation_flipped = (ew > eh * 1.1 and height > width * 1.1) or (eh > ew * 1.1 and width > height * 1.1)
    undersized = width < ew * 0.5 or height < eh * 0.5
    if orientation_flipped:
        reason = "横竖方向翻转"
    elif undersized:
        reason = "实际分辨率低于声明视口 50%"
    elif drift > _ASPECT_DRIFT_MAX:
        reason = f"宽高比偏差 {drift * 100:.1f}%"
    else:
        return None
    return {
        "code": "dimension_mismatch",
        "severity": "error",
        "message": f"真实尺寸 {width}x{height} 与声明视口 {ew}x{eh} 不匹配（{reason}）",
    }


def _luma_stats_from_rgb_bytes(buf: bytes) -> tuple[float, float]:
    n = len(buf) // 3
    if n == 0:
        return 0.0, 0.0
    total = 0.0
    sq_total = 0.0
    for i in range(0, n * 3, 3):
        luma = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]
        total += luma
        sq_total += luma * luma
    mean = total / n
    var = max(0.0, sq_total / n - mean * mean)
    return mean, math.sqrt(var)


def _edge_strip_jump(band_lumas: list[tuple[float, float]]) -> float:
    """在 1..6px 范围内寻找均匀外边条与紧邻内侧参考带的最大亮度阶跃。"""
    depth = len(band_lumas)
    best = 0.0
    for border_w in range(1, min(7, depth - 2)):
        outer_means = [band_lumas[i][0] for i in range(border_w)]
        outer_stds = [band_lumas[i][1] for i in range(border_w)]
        if max(outer_stds) > _EDGE_UNIFORM_STD or (max(outer_means) - min(outer_means)) > 5.0:
            continue
        inner_slice = band_lumas[border_w : border_w + 2]
        if max(s for _, s in inner_slice) > _EDGE_INNER_STD_MAX:
            continue
        om = sum(outer_means) / border_w
        im = sum(m for m, _ in inner_slice) / len(inner_slice)
        jump = abs(om - im)
        if jump > best:
            best = jump
    return round(best, 2)


def _compute_native_edge_jumps(im) -> tuple[dict[str, float], list[str]]:
    w, h = im.size
    if w < 32 or h < 32:
        return {}, []
    band = min(10, w // 4, h // 4)
    crops = (
        ("top", im.crop((0, 0, w, band)), True, False),
        ("bottom", im.crop((0, h - band, w, h)), True, True),
        ("left", im.crop((0, 0, band, h)), False, False),
        ("right", im.crop((w - band, 0, w, h)), False, True),
    )
    jumps: dict[str, float] = {}
    anomalies: list[str] = []
    for name, crop, is_horiz, reverse in crops:
        cw, ch = crop.size
        buf = crop.tobytes()
        lines: list[tuple[float, float]] = []
        if is_horiz:
            stride = cw * 3
            indices = range(ch - 1, -1, -1) if reverse else range(ch)
            for y in indices:
                lines.append(_luma_stats_from_rgb_bytes(buf[y * stride : (y + 1) * stride]))
        else:
            indices = range(cw - 1, -1, -1) if reverse else range(cw)
            for x in indices:
                col = bytearray()
                for y in range(ch):
                    off = (y * cw + x) * 3
                    col.extend(buf[off : off + 3])
                lines.append(_luma_stats_from_rgb_bytes(bytes(col)))
        jump = _edge_strip_jump(lines)
        jumps[name] = jump
        if jump >= _EDGE_JUMP_WARN:
            anomalies.append(f"{name} 边亮度跳变 {jump}（疑似边缘漏底/黑边白边）")
    return jumps, anomalies


def _bbox_from_row_col_counts(row_hits: list[int], col_hits: list[int], w: int, h: int) -> dict[str, float] | None:
    min_row_px = max(2, round(w * 0.01))
    min_col_px = max(2, round(h * 0.01))
    ys = [y for y, cnt in enumerate(row_hits) if cnt >= min_row_px]
    xs = [x for x, cnt in enumerate(col_hits) if cnt >= min_col_px]
    if not ys or not xs:
        return None
    return {
        "top": round(ys[0] / h * 100, 1),
        "bottom": round((h - 1 - ys[-1]) / h * 100, 1),
        "left": round(xs[0] / w * 100, 1),
        "right": round((w - 1 - xs[-1]) / w * 100, 1),
    }


def _consensus_corner_bg(corners: list[tuple[float, float, float]]) -> tuple[float, float, float] | None:
    def pair_diff(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
        return max(abs(a[c] - b[c]) for c in range(3))

    for omit in (None, 0, 1, 2, 3):
        subset = [c for idx, c in enumerate(corners) if idx != omit]
        if max(pair_diff(subset[i], subset[j]) for i in range(len(subset)) for j in range(i + 1, len(subset))) <= _BG_CORNER_DIFF_MAX:
            return tuple(sum(item[c] for item in subset) / len(subset) for c in range(3))  # type: ignore[return-value]
    return None


def _compute_bleed_margins_rgb(buf: bytes, w: int, h: int) -> dict[str, float] | None:
    if w < 24 or h < 24:
        return None
    patch = min(6, w // 8, h // 8)
    corners: list[tuple[float, float, float]] = []
    for cx, cy in ((0, 0), (w - patch, 0), (0, h - patch), (w - patch, h - patch)):
        sr = sg = sb = 0
        count = patch * patch
        for y in range(cy, cy + patch):
            for x in range(cx, cx + patch):
                off = (y * w + x) * 3
                sr += buf[off]
                sg += buf[off + 1]
                sb += buf[off + 2]
        corners.append((sr / count, sg / count, sb / count))
    bg = _consensus_corner_bg(corners)
    if bg is None:
        return None
    row_hits = [0] * h
    col_hits = [0] * w
    for y in range(h):
        row_off = y * w * 3
        for x in range(w):
            off = row_off + x * 3
            if abs(buf[off] - bg[0]) + abs(buf[off + 1] - bg[1]) + abs(buf[off + 2] - bg[2]) > _BG_PIXEL_DIFF_MIN:
                row_hits[y] += 1
                col_hits[x] += 1
    return _bbox_from_row_col_counts(row_hits, col_hits, w, h)


def _prepare_pillow_sample(raw, image_cls):
    """兼容透明 RGBA 图像：检全透明废图、按不透明像素算透明底出血，并反差叠底合成 RGB。"""
    has_alpha = raw.mode in ("RGBA", "LA", "PA") or (raw.mode == "P" and "transparency" in raw.info)
    if has_alpha and raw.mode == "RGBA" and raw.getextrema()[3][0] == 255:
        has_alpha = False
    if not has_alpha:
        rgb = raw.convert("RGB")
        edge_jumps, edge_warns = _compute_native_edge_jumps(rgb)
        if max(rgb.size) > _MAX_SAMPLE_EDGE:
            rgb.thumbnail((_MAX_SAMPLE_EDGE, _MAX_SAMPLE_EDGE))
        w, h = rgb.size
        buf = rgb.tobytes()
        bleed = _compute_bleed_margins_rgb(buf, w, h)
        return buf, w, h, edge_jumps, edge_warns, bleed, None

    rgba = raw.convert("RGBA")
    if max(rgba.size) > _MAX_SAMPLE_EDGE:
        rgba.thumbnail((_MAX_SAMPLE_EDGE, _MAX_SAMPLE_EDGE))
    w, h = rgba.size
    raw_bytes = rgba.tobytes()
    total = w * h
    row_hits = [0] * h
    col_hits = [0] * w
    opaque_luma_sum = 0.0
    opaque_count = 0
    for y in range(h):
        base = y * w * 4
        for x in range(w):
            off = base + x * 4
            if raw_bytes[off + 3] >= _ALPHA_OPAQUE_MIN:
                opaque_count += 1
                row_hits[y] += 1
                col_hits[x] += 1
                opaque_luma_sum += 0.299 * raw_bytes[off] + 0.587 * raw_bytes[off + 1] + 0.114 * raw_bytes[off + 2]
    if total == 0 or opaque_count / total < _ALPHA_OPAQUE_RATIO_MIN:
        return b"", w, h, {}, [], None, {
            "code": "blank_or_solid",
            "severity": "error",
            "message": f"疑似全透明废图（不透明像素占比 {opaque_count / max(total, 1) * 100:.2f}%）",
        }
    fg_mean = opaque_luma_sum / opaque_count
    bg_rgba = (255, 255, 255, 255) if fg_mean < 140 else (28, 30, 34, 255)
    composed = image_cls.alpha_composite(image_cls.new("RGBA", (w, h), bg_rgba), rgba).convert("RGB")
    buf = composed.tobytes()
    corner_alpha_clear = sum(
        1 for cx, cy in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1))
        if raw_bytes[(cy * w + cx) * 4 + 3] < _ALPHA_OPAQUE_MIN
    )
    bleed = _bbox_from_row_col_counts(row_hits, col_hits, w, h) if corner_alpha_clear >= 3 else _compute_bleed_margins_rgb(buf, w, h)
    edge_jumps, edge_warns = ({}, []) if corner_alpha_clear >= 3 else _compute_native_edge_jumps(composed)
    return buf, w, h, edge_jumps, edge_warns, bleed, None


def _dominant_color_ratio(buf: bytes) -> float:
    n = len(buf) // 3
    if n == 0:
        return 1.0
    buckets = Counter((buf[i] >> 3, buf[i + 1] >> 3, buf[i + 2] >> 3) for i in range(0, n * 3, 3))
    br, bg, bb = buckets.most_common(1)[0][0]
    r0, g0, b0 = br * 8 + 4, bg * 8 + 4, bb * 8 + 4
    matched = sum(
        1 for i in range(0, n * 3, 3)
        if abs(buf[i] - r0) + abs(buf[i + 1] - g0) + abs(buf[i + 2] - b0) <= 18
    )
    return matched / n


def _run_pillow_probe(path: Path, *, check_bleed: bool) -> tuple[str, dict[str, Any], list[dict[str, str]]]:
    try:
        from PIL import Image  # type: ignore[import-not-found]
    except ImportError:
        return "header_only", {}, []
    try:
        with Image.open(path) as raw:
            buf, _w, _h, edge_jumps, edge_warns, bleed, alpha_issue = _prepare_pillow_sample(raw, Image)
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        return "pillow_error", {}, [{"code": "image_decode_failed", "severity": "error", "message": f"图片解码失败：{exc}"}]
    if alpha_issue is not None:
        return "pillow", {"luma_mean": 0.0, "luma_std": 0.0, "edge_luma_jumps": {}}, [alpha_issue]
    if not buf:
        return "pillow", {}, [{"code": "blank_or_solid", "severity": "error", "message": "图片无有效像素"}]
    luma_mean, luma_std = _luma_stats_from_rgb_bytes(buf)
    dominant = _dominant_color_ratio(buf)
    issues: list[dict[str, str]] = []
    if luma_std < _BLANK_STD_MAX and dominant >= _BLANK_DOMINANT_MIN:
        tone = "全白/极亮" if luma_mean > 235 else ("全黑/极暗" if luma_mean < 20 else "纯单色")
        issues.append({
            "code": "blank_or_solid",
            "severity": "error",
            "message": f"疑似{tone}废图（亮度均值 {luma_mean:.1f}，标准差 {luma_std:.2f}，单色占比 {dominant * 100:.1f}%）",
        })
    for msg in edge_warns:
        issues.append({"code": "edge_leak_or_seam", "severity": "warning", "message": msg})
    if check_bleed and bleed is not None:
        tight = [
            f"{side}={val:.1f}%"
            for side, val in bleed.items()
            if val < (_TIGHT_BOTTOM_PCT if side == "bottom" else _TIGHT_BLEED_PCT)
        ]
        if tight:
            issues.append({
                "code": "tight_bleed",
                "severity": "warning",
                "message": f"主体距画布边缘出血偏紧（{', '.join(tight)}），存在贴边或裁切风险",
            })
    metrics: dict[str, Any] = {"luma_mean": round(luma_mean, 1), "luma_std": round(luma_std, 2), "edge_luma_jumps": edge_jumps}
    if bleed is not None:
        metrics["bleed_margins_pct"] = bleed
    return "pillow", metrics, issues


def inspect_image_file(
    path: Path,
    *,
    display_path: str | None = None,
    expected_size: str | None = None,
    check_bleed: bool = False,
    compute_hash: bool = True,
) -> dict[str, Any]:
    label = display_path or str(path)
    if not path.is_file():
        return {
            "path": label,
            "exists": False,
            "valid_header": False,
            "format": "missing",
            "pixel_probe": "skipped",
            "issues": [{"code": "image_missing", "severity": "error", "message": f"图片不存在：{label}"}],
        }
    size_bytes = path.stat().st_size
    fmt, dims = read_image_header(path)
    digest = _sha256_file(path) if compute_hash else None
    issues: list[dict[str, str]] = []
    if size_bytes < 1024:
        issues.append({"code": "image_too_small", "severity": "warning", "message": f"图片体积仅 {size_bytes} B，疑似占位图"})
    if dims is None:
        issues.append({"code": "invalid_image_header", "severity": "error", "message": f"无法识别合法图片文件头（PNG/JPEG/GIF/WebP）：{label}"})
        return {
            "path": label, "exists": True, "size_bytes": size_bytes, "sha256": digest,
            "valid_header": False, "format": fmt, "width": None, "height": None,
            "pixel_probe": "header_only", "metrics": {}, "issues": issues,
        }
    width, height = dims
    size_issue = _check_expected_size(width, height, expected_size, allow_tall_page=not check_bleed)
    if size_issue is not None:
        issues.append(size_issue)
    probe_mode, metrics, pixel_issues = _run_pillow_probe(path, check_bleed=check_bleed)
    issues.extend(pixel_issues)
    return {
        "path": label, "exists": True, "size_bytes": size_bytes, "sha256": digest,
        "valid_header": True, "format": fmt, "width": width, "height": height,
        "aspect_ratio": round(width / height, 3), "pixel_probe": probe_mode,
        "metrics": metrics, "issues": issues,
    }


def _format_summary_line(item: dict[str, Any]) -> str:
    if not item.get("exists"):
        return f"- `{item['path']}`：缺失（error）"
    if not item.get("valid_header"):
        return f"- `{item['path']}`：非合法图片头（{item.get('size_bytes', 0)} B）"
    parts = [f"{item['width']}x{item['height']} ({item['format']}, {item['size_bytes'] // 1024} KB)"]
    metrics = item.get("metrics") or {}
    if "luma_mean" in metrics:
        parts.append(f"亮度={metrics['luma_mean']}±{metrics['luma_std']}")
    bleed = metrics.get("bleed_margins_pct")
    if isinstance(bleed, dict):
        parts.append(f"四边出血=上{bleed['top']}%/下{bleed['bottom']}%/左{bleed['left']}%/右{bleed['right']}%")
    issues = item.get("issues") or []
    flag = "；告警：" + "；".join(entry["message"] for entry in issues) if issues else "；硬指标正常"
    return f"- `{item['path']}`：{'，'.join(parts)}{flag}"


def _resolve_inspect_path(target: Path, raw: str) -> tuple[Path | None, dict[str, str] | None]:
    p = Path(raw)
    if p.is_absolute():
        return p.resolve(), None
    if ".." in p.parts:
        return None, {"code": "image_outside_target", "severity": "error", "message": f"相对图片路径不得包含越界段 '..'：{raw}"}
    resolved = (target / p).resolve()
    if not resolved.is_relative_to(target):
        return None, {"code": "image_outside_target", "severity": "error", "message": f"相对图片路径（或符号链接）越出项目目录：{raw}"}
    return resolved, None


def inspect_image_paths(
    target: Path,
    raw_paths: Sequence[str],
    *,
    expected_sizes: Sequence[str] | None = None,
    check_bleed: bool = False,
) -> dict[str, Any]:
    target = Path(target).resolve()
    sizes = list(expected_sizes or [])
    if len(sizes) > len(raw_paths):
        raise ValueError(f"--expected-size 数量（{len(sizes)}）多于 --image 数量（{len(raw_paths)}）")
    for spec in sizes:
        if parse_viewport_size(spec) is None:
            raise ValueError(f"--expected-size 格式无效：{spec}（必须形如 1600x640）")
    images: list[dict[str, Any]] = []
    seen_hashes: dict[str, str] = {}
    duplicates: list[dict[str, str]] = []
    for idx, raw in enumerate(raw_paths):
        resolved, path_issue = _resolve_inspect_path(target, raw)
        if path_issue is not None or resolved is None:
            images.append({"path": raw, "exists": False, "valid_header": False, "format": "invalid", "pixel_probe": "skipped", "issues": [path_issue]})
            continue
        exp = sizes[idx] if idx < len(sizes) else None
        report = inspect_image_file(resolved, display_path=raw, expected_size=exp, check_bleed=check_bleed)
        digest = report.get("sha256")
        if isinstance(digest, str):
            if digest in seen_hashes:
                msg = f"与 {seen_hashes[digest]} 完全相同（重复截图）"
                report["issues"].append({"code": "duplicate_image", "severity": "error", "message": msg})
                duplicates.append({"path": raw, "duplicate_of": seen_hashes[digest]})
            else:
                seen_hashes[digest] = raw
        images.append(report)
    errors = [{"path": item["path"], **issue} for item in images for issue in item.get("issues", []) if issue.get("severity") == "error"]
    warnings = [{"path": item["path"], **issue} for item in images for issue in item.get("issues", []) if issue.get("severity") == "warning"]
    return {
        "status": "failed" if errors else "passed",
        "checked_count": len(images),
        "images": images,
        "duplicates": duplicates,
        "errors": errors,
        "warnings": warnings,
        "summary_lines": [_format_summary_line(item) for item in images],
    }


def validate_packet_ui_images(
    ctx: PacketContext,
    image_targets: Sequence[tuple[Path, str, str | None]],
    *,
    check_bleed: bool = False,
    legacy_warn_only: bool = False,
) -> list[dict[str, Any]]:
    """供 runtime check 复用：对真实图片头执行尺寸/空白/损坏门禁，存量未改提交态包降级为 WARN 保兼容。"""
    reports: list[dict[str, Any]] = []
    emit = ctx.warn if legacy_warn_only else ctx.error
    for path, ref, expected_size in image_targets:
        report = inspect_image_file(
            path, display_path=ref, expected_size=expected_size, check_bleed=check_bleed, compute_hash=False,
        )
        reports.append(report)
        if not report.get("valid_header"):
            continue
        for issue in report.get("issues", []):
            code = issue["code"]
            if code == "blank_or_solid":
                emit("runtime_ui_image_blank", f"{ref} {issue['message']}", ref)
            elif code == "image_decode_failed":
                emit("runtime_ui_image_corrupt", f"{ref} {issue['message']}", ref)
            elif code == "dimension_mismatch":
                emit("runtime_ui_viewport_size_mismatch", f"{ref} {issue['message']}", ref)
            elif code == "edge_leak_or_seam":
                ctx.warn("runtime_ui_image_edge_anomaly", f"{ref} {issue['message']}", ref)
            elif code == "tight_bleed":
                ctx.warn("runtime_ui_image_tight_bleed", f"{ref} {issue['message']}", ref)
    return reports
