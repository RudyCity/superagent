#!/usr/bin/env python3
"""Offline colour + text analysis for the vision-to-code pipeline.

Contract: one bounded JSON request via stdin, one JSON reply on stdout.
UI detection stays in the UI-DETR-1 daemon (Torch venv); this worker runs in
the pinned OCR venv so it can decode the screenshot, sample per-region colours
and read the visible text with PP-OCRv6. It never downloads weights and never
uses the network. A missing OCR model degrades to colours only with a warning.
"""
from __future__ import annotations

import json
import math
import sys
from collections import Counter
from pathlib import Path

MAX_REQUEST_BYTES = 64 * 1024
MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_PIXELS = 40_000_000
MAX_BOXES = 400
MAX_FILLS = 160
MAX_LINES = 400
MAX_LINE_CHARS = 200
MAX_ASSETS = 20
ASSET_MIN_SIDE = 48
ASSET_MAX_SIDE = 2048
ASSET_INK_MAX = 0.5  # a box "dominated by ink" is half covered by the sampled ink
RADIUS_MAX = 24
RADIUS_DEPTHS = 10
INK_DELTA = 0.12  # normalised luminance separation that counts as ink
SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
TIER_ORDER = ("small", "tiny", "medium")
_model_root = Path.home() / ".superagent-r" / "models" / "pdf-ocr-v6"
_verified: set[str] = set()


def fail(code: str, message: str) -> dict:
    return {"status": "failed", "code": code, "message": message}


def as_hex(rgb) -> str:
    r, g, b = (max(0, min(255, int(round(v)))) for v in rgb[:3])
    return "#%02x%02x%02x" % (r, g, b)


def luminance(rgb) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def quantize(image, colors: int):
    """Return [(rgb tuple, pixel count)] ordered by frequency, most common first."""
    small = image.copy()
    small.thumbnail((192, 192))
    q = small.quantize(colors=colors, method=0)  # Image.Quantize.MEDIANCUT
    palette = q.getpalette() or []
    counted = q.getcolors(maxcolors=192 * 192) or []
    out = []
    for count, index in sorted(counted, key=lambda item: item[0], reverse=True):
        base = index * 3
        if base + 2 >= len(palette):
            continue
        out.append(((palette[base], palette[base + 1], palette[base + 2]), count))
    return out


def border_background(image):
    width, height = image.size
    step_x = max(1, width // 64)
    step_y = max(1, height // 64)
    pixels = []
    for x in range(0, width, step_x):
        pixels.append(image.getpixel((min(x, width - 1), 0)))
        pixels.append(image.getpixel((min(x, width - 1), height - 1)))
    for y in range(0, height, step_y):
        pixels.append(image.getpixel((0, min(y, height - 1))))
        pixels.append(image.getpixel((width - 1, min(y, height - 1))))
    common, _ = Counter(pixels).most_common(1)[0]
    return common


def contrast_ink(background):
    return (255, 255, 255) if luminance(background) < 140 else (17, 17, 17)


def region_colours(image, box, fallback_bg):
    width, height = image.size
    x1, y1, x2, y2 = box
    x1, y1 = max(0, min(width - 1, x1)), max(0, min(height - 1, y1))
    x2, y2 = max(x1 + 1, min(width, x2)), max(y1 + 1, min(height, y2))
    crop = image.crop((x1, y1, x2, y2))
    if crop.width < 3 or crop.height < 3:
        return fallback_bg, contrast_ink(fallback_bg)
    # Sample the interior only: a detection box often includes a few pixels of
    # the surrounding page, which would otherwise win the "farthest colour" ink
    # vote on a saturated button.
    inset_x = min(6, max(0, int(crop.width * 0.12)))
    inset_y = min(6, max(0, int(crop.height * 0.12)))
    if crop.width - 2 * inset_x >= 4 and crop.height - 2 * inset_y >= 4:
        crop = crop.crop((inset_x, inset_y, crop.width - inset_x, crop.height - inset_y))
    ranked = quantize(crop, 8)
    if not ranked:
        return fallback_bg, contrast_ink(fallback_bg)
    total = sum(count for _, count in ranked) or 1
    background = ranked[0][0]
    bg_lum = luminance(background)
    ink, best = None, 0.0
    floor = max(2, int(total * 0.01))
    for rgb, count in ranked[1:]:
        if count < floor:
            continue
        # Luminance separation beats RGB distance: a few pixels of the page
        # border must not outvote white text on a saturated button.
        delta = abs(luminance(rgb) - bg_lum)
        if delta >= 0.12 and delta > best:
            ink, best = rgb, delta
    if ink is None:
        ink = contrast_ink(background)
    return background, ink


def hex_to_rgb(value: str):
    raw = value.lstrip("#")
    if len(raw) != 6:
        return (0, 0, 0)
    return (int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16))


def close_pixel(pixel, colour, tolerance: int) -> bool:
    return (
        abs(pixel[0] - colour[0]) <= tolerance
        and abs(pixel[1] - colour[1]) <= tolerance
        and abs(pixel[2] - colour[2]) <= tolerance
    )


def corner_radius(component, rect) -> int:
    """Circle-fit the corner radius of a fill component.

    At depth d below the top edge a rounded rectangle of radius r starts
    i(d) = r - sqrt(r^2 - (r-d)^2) pixels inside its bounding box. Measure the
    left and right insets on the rows just under the top edge and keep the
    integer radius with the least squared error. Rows whose edge strip is
    broken (a glyph or an antialiased speck touching the border) are ignored.
    """
    import numpy as np

    x1, y1, x2, y2 = rect
    width = x2 - x1
    if width < 2:
        return 0
    min_run = 3 if width >= 12 else 1
    measured = []
    for depth in range(0, min(RADIUS_DEPTHS, RADIUS_MAX) + 1):
        row = y1 + depth
        if row > y2:
            break
        columns = np.flatnonzero(component[row])
        if not columns.size:
            continue
        left_inset = int(columns[0]) - x1
        right_inset = x2 - int(columns[-1])
        run = 1
        while run < columns.size and int(columns[run]) == int(columns[0]) + run:
            run += 1
        if run < min_run:
            continue
        measured.append((depth, (left_inset + right_inset) / 2.0))
    if not measured:
        return 0
    best_radius, best_error = 0, float("inf")
    for radius in range(0, RADIUS_MAX + 1):
        error = 0.0
        for depth, inset in measured:
            if depth < radius:
                model = radius - math.sqrt(radius * radius - (radius - depth) ** 2)
            else:
                model = 0.0
            error += (inset - model) ** 2
        if error < best_error:
            best_radius, best_error = radius, error
    return best_radius


def fill_rect(image, box, colour, tolerance=11):
    """Recover the uniform fill (input, button, card) a text box sits inside.

    Detection often reports only the placeholder or label box. The control
    outline is the connected region of the sampled fill colour: a bounded
    flood-fill stops at the border, and the component's bounding box plus a
    circle fit to its top corner insets gives the control rectangle and radius.
    """
    import cv2
    import numpy as np

    width, height = image.size
    x1, y1, x2, y2 = (int(v) for v in box)
    if x2 - x1 < 6 or y2 - y1 < 6:
        return None
    # A control's fill can sit far from its label (a panel label at the left
    # edge), so probe over the whole image rather than a box-centred window.
    rx1, ry1 = 0, 0
    rx2, ry2 = width, height
    roi = np.array(image)

    colour_array = np.array(colour, dtype=int)
    close = np.abs(roi.astype(int) - colour_array).max(axis=2) <= tolerance
    bx1, by1 = max(0, x1 - rx1), max(0, y1 - ry1)
    bx2, by2 = min(roi.shape[1], x2 - rx1), min(roi.shape[0], y2 - ry1)
    if bx2 <= bx1 or by2 <= by1:
        return None

    # A glyph hole (the counter of "o", the inside of "p") can trap a seed, so
    # try the padding corners first and keep the largest component.
    candidates = [
        (bx1 - 4, (by1 + by2) // 2),
        (bx2 + 4, (by1 + by2) // 2),
        ((bx1 + bx2) // 2, by1 - 4),
        ((bx1 + bx2) // 2, by2 + 4),
        (bx1 + 2, by1 + 2),
        (bx2 - 3, by1 + 2),
        (bx1 + 2, by2 - 3),
        (bx2 - 3, by2 - 3),
        ((bx1 + bx2) // 2, (by1 + by2) // 2),
    ]
    component = None
    for seed_x, seed_y in candidates:
        if not (0 <= seed_x < roi.shape[1] and 0 <= seed_y < roi.shape[0]):
            continue
        if not close[seed_y, seed_x]:
            continue
        mask = np.zeros((roi.shape[0] + 2, roi.shape[1] + 2), np.uint8)
        cv2.floodFill(
            roi.copy(), mask, (seed_x, seed_y), 0,
            loDiff=(tolerance, tolerance, tolerance),
            upDiff=(tolerance, tolerance, tolerance),
            flags=4 | cv2.FLOODFILL_FIXED_RANGE | cv2.FLOODFILL_MASK_ONLY | (255 << 8),
        )
        found = mask[1:-1, 1:-1] > 0
        if component is None or found.sum() > component.sum():
            component = found
    if component is None:
        return None
    ys, xs = np.nonzero(component)
    if not len(xs):
        return None
    rect = [
        int(xs.min()) + rx1,
        int(ys.min()) + ry1,
        int(xs.max()) + rx1,
        int(ys.max()) + ry1,
    ]
    rect_width = rect[2] - rect[0]
    rect_height = rect[3] - rect[1]
    if rect_width < 6 or rect_height < 6:
        return None
    if rect_width > width * 0.9 or rect_height > 300:
        return None
    if not (rect[0] <= x1 + 6 and rect[1] <= y1 + 6 and rect[2] >= x2 - 6 and rect[3] >= y2 - 6):
        return None
    coverage = float(component.sum()) / max(1, (rect_width + 1) * (rect_height + 1))
    # A panel legitimately contains controls, so its fill covers less of the box
    # than a text-only card does.
    if coverage < (0.4 if rect_width > 200 else 0.8):
        return None

    radius = corner_radius(component, (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())))
    return {"box": rect, "coverage": round(min(1.0, coverage), 3), "radius": radius}


def probe_fill(image, bounds, colour, page_area):
    """Validate a recovered fill and report its growth over the detected box."""
    found = fill_rect(image, bounds, colour)
    if not found or found["coverage"] < 0.55:
        return None
    x1, y1, x2, y2 = found["box"]
    if not (x1 <= bounds[0] + 4 and y1 <= bounds[1] + 4 and x2 >= bounds[2] - 4 and y2 >= bounds[3] - 4):
        return None
    box_area = max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))
    rect_area = max(0, (x2 - x1) * (y2 - y1))
    growth = rect_area / box_area
    if growth < 0.95 or growth > 120 or rect_area > page_area * 0.25:
        return None
    return {
        "box": found["box"],
        "coverage": found["coverage"],
        "radius": found["radius"],
        "growth": round(growth, 2),
    }


def text_ink_height(image, box, background) -> int:
    """Tight glyph height inside an OCR line box.

    Pixels whose normalised luminance differs from the sampled local
    background by INK_DELTA count as ink; the height is the vertical extent of
    the ink rows. Falls back to the OCR box height when the crop holds no
    usable ink. Downstream turns this into a font size.
    """
    import numpy as np

    width, height = image.size
    x1, y1, x2, y2 = (int(v) for v in box)
    x1, y1 = max(0, min(width - 1, x1)), max(0, min(height - 1, y1))
    x2, y2 = max(x1 + 1, min(width, x2)), max(y1 + 1, min(height, y2))
    fallback = y2 - y1
    pixels = np.asarray(image.crop((x1, y1, x2, y2)), dtype=np.float32)
    luma = (pixels[:, :, 0] * 0.2126 + pixels[:, :, 1] * 0.7152 + pixels[:, :, 2] * 0.0722) / 255.0
    background_luma = (background[0] * 0.2126 + background[1] * 0.7152 + background[2] * 0.0722) / 255.0
    ink = np.abs(luma - background_luma) >= INK_DELTA
    # A couple of antialiased specks must not stretch the measured band.
    rows = np.flatnonzero(ink.sum(axis=1) >= max(1, int(round(luma.shape[1] * 0.04))))
    if not rows.size:
        return fallback
    return max(1, int(rows[-1] - rows[0]) + 1)


def sampled_ink_share(image, box, colour) -> float:
    """Fraction of a box covered by its sampled ink colour."""
    import numpy as np

    width, height = image.size
    x1, y1, x2, y2 = (int(v) for v in box)
    x1, y1 = max(0, min(width - 1, x1)), max(0, min(height - 1, y1))
    x2, y2 = max(x1 + 1, min(width, x2)), max(y1 + 1, min(height, y2))
    pixels = np.asarray(image.crop((x1, y1, x2, y2)), dtype=np.int16)
    close = np.abs(pixels[:, :, :3] - np.array(colour, dtype=np.int16)).max(axis=2) <= 24
    return float(close.mean())


def prepare_asset_dir(raw):
    """Return a resolved, non-symlink directory for asset crops.

    Raises ValueError when the request points at something this worker must not
    write to; the caller turns that into a warning and keeps the reply.
    """
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("assetDir must be a non-empty absolute path.")
    folder = Path(raw)
    if not folder.is_absolute():
        raise ValueError("assetDir must be absolute.")
    if folder.is_symlink():
        raise ValueError("assetDir must not be a symlink.")
    folder.mkdir(parents=True, exist_ok=True)
    resolved = folder.resolve()
    if not resolved.is_dir():
        raise ValueError("assetDir is not a directory.")
    return resolved


def export_assets(image, candidates, asset_dir, warnings) -> list:
    """Write honest PNG crops for non-text element boxes.

    Every target path is built from the box index inside `asset_dir`, so no
    request value can escape it; a pre-existing symlink at the target name is
    skipped rather than followed, and one bad crop never fails the reply.
    """
    if asset_dir is None:
        return []
    assets = []
    for index, bounds in candidates:
        if len(assets) >= MAX_ASSETS:
            warnings.append(f"asset-limit-stopped-at:{MAX_ASSETS}")
            break
        target = asset_dir / f"asset-{index}.png"
        if target.is_symlink():  # never write through a pre-existing link
            continue
        try:
            x1, y1, x2, y2 = bounds
            x1, y1 = max(0, x1), max(0, y1)
            x2, y2 = min(image.width, x2), min(image.height, y2)
            if x2 - x1 < ASSET_MIN_SIDE or y2 - y1 < ASSET_MIN_SIDE:
                continue
            crop = image.crop((x1, y1, x2, y2))
            crop.save(target, format="PNG")
            if target.is_symlink() or target.resolve().parent != asset_dir:
                continue
            assets.append(
                {
                    "index": index,
                    "path": str(target),
                    "width": int(crop.width),
                    "height": int(crop.height),
                    "bytes": int(target.stat().st_size),
                }
            )
        except Exception:  # noqa: BLE001 - a broken crop must not kill the reply
            continue
    return assets


def load_ocr(tier: str):
    """Create the pinned offline PP-OCRv6 engine; raises when not provisioned."""
    import rapidocr
    from rapidocr import EngineType, ModelType, OCRVersion, RapidOCR

    enum = {"tiny": ModelType.TINY, "small": ModelType.SMALL, "medium": ModelType.MEDIUM}[tier]
    root = _model_root / tier
    dictionary = root / ("ppocrv6_tiny_dict.txt" if tier == "tiny" else "ppocrv6_dict.txt")
    params = {
        "Global.use_cls": False,
        "Global.log_level": "error",
        "Det.engine_type": EngineType.ONNXRUNTIME,
        "Rec.engine_type": EngineType.ONNXRUNTIME,
        "Det.model_type": enum,
        "Rec.model_type": enum,
        "Det.ocr_version": OCRVersion.PPOCRV6,
        "Rec.ocr_version": OCRVersion.PPOCRV6,
        "Det.lang_type": "ch",
        "Rec.lang_type": "ch",
        "Det.model_path": str(root / f"PP-OCRv6_det_{tier}.onnx"),
        "Rec.model_path": str(root / f"PP-OCRv6_rec_{tier}.onnx"),
        "Rec.rec_keys_path": str(dictionary),
    }
    cls_path = Path(rapidocr.__file__).parent / "models" / "ch_ppocr_mobile_v2.0_cls_mobile.onnx"
    if not cls_path.is_file():
        raise ValueError("Bundled orientation classifier is not provisioned.")
    params["Cls.model_path"] = str(cls_path)
    return RapidOCR(params=params)


def pick_tier(requested: str) -> str:
    if requested in TIER_ORDER:
        return requested
    for tier in TIER_ORDER:
        if (_model_root / tier / f"PP-OCRv6_rec_{tier}.onnx").is_file():
            return tier
    return ""


def ocr_lines(image_path: Path, tier: str):
    engine = load_ocr(tier)
    result = engine(str(image_path))
    texts = list(result.txts or [])
    boxes = result.boxes
    scores = list(result.scores or [])
    lines = []
    for index, text in enumerate(texts[:MAX_LINES]):
        clean = " ".join(str(text).split())[:MAX_LINE_CHARS]
        if not clean:
            continue
        quad = boxes[index].tolist() if boxes is not None and index < len(boxes) else []
        if len(quad) < 4:
            continue
        xs = [float(point[0]) for point in quad]
        ys = [float(point[1]) for point in quad]
        box = [int(round(min(xs))), int(round(min(ys))), int(round(max(xs))), int(round(max(ys)))]
        confidence = float(scores[index]) if index < len(scores) else 0.0
        lines.append({"text": clean, "box": box, "confidence": round(confidence, 4)})
    return lines


def main(request: dict) -> dict:
    if not isinstance(request, dict):
        return fail("invalid_input", "Expected an object request.")
    raw_path = request.get("imagePath")
    if not isinstance(raw_path, str) or not raw_path.strip():
        return fail("invalid_input", "imagePath is required.")
    image_path = Path(raw_path)
    if not image_path.is_absolute():
        return fail("invalid_input", "imagePath must be absolute.")
    if not image_path.is_file() or image_path.is_symlink():
        return fail("image_missing", "imagePath must be a regular file.")
    if image_path.suffix.lower() not in SUFFIXES:
        return fail("unsupported_image", "Supported formats: png, jpg, jpeg, webp, bmp.")
    if image_path.stat().st_size > MAX_IMAGE_BYTES:
        return fail("image_too_large", "Image exceeds the 25 MiB limit.")

    from PIL import Image, ImageOps

    try:
        source = Image.open(image_path)
        source.load()
        image = ImageOps.exif_transpose(source).convert("RGB")
    except Exception as error:  # noqa: BLE001 - report the decoder message only
        return fail("image_decode_failed", f"Cannot decode the image: {error}")
    width, height = image.size
    if width < 8 or height < 8 or width * height > MAX_PIXELS:
        return fail("image_dimensions", "Image must be between 8x8 and 40 megapixels.")

    warnings = []
    ranked = quantize(image, 12)
    total = sum(count for _, count in ranked) or 1
    palette = [{"hex": as_hex(rgb), "share": round(count / total, 3)} for rgb, count in ranked[:10]]
    page_rgb = border_background(image)
    background = as_hex(page_rgb)

    boxes = request.get("boxes")
    boxes = boxes if isinstance(boxes, list) else []
    wants_assets = request.get("assetDir") is not None
    # Explicit image targets from the TypeScript side (elements it already
    # classified as image/iframe). When present, only those boxes are cropped and
    # the ink-share heuristic is skipped because the label is known.
    raw_targets = request.get("assetBoxes")
    asset_targets = []
    if isinstance(raw_targets, list):
        for target in raw_targets[:MAX_ASSETS]:
            if isinstance(target, list) and len(target) == 4 and all(isinstance(v, (int, float)) for v in target):
                asset_targets.append([int(v) for v in target])

    def is_asset_target(bounds) -> bool:
        if not asset_targets:
            return False
        return any(all(abs(bounds[i] - target[i]) <= 4 for i in range(4)) for target in asset_targets)

    regions = []
    probe_targets = []
    asset_candidates = []
    valid_bounds = []
    page_area = width * height
    for index, box in enumerate(boxes[:MAX_BOXES]):
        if not isinstance(box, list) or len(box) != 4 or not all(isinstance(v, (int, float)) for v in box):
            continue
        bounds = [int(v) for v in box]
        valid_bounds.append(bounds)
        bg, fg = region_colours(image, bounds, page_rgb)
        regions.append({"index": index, "bg": as_hex(bg), "fg": as_hex(fg)})
        box_width = bounds[2] - bounds[0]
        box_height = bounds[3] - bounds[1]
        if 6 <= box_height <= 140 and 6 <= box_width <= width * 0.8 and len(probe_targets) < MAX_FILLS:
            probe_targets.append((index, bounds, bg))
        # Explicit targets are cropped from their detected box; otherwise fall
        # back to the label-free size/ink heuristic.
        targeted = is_asset_target(bounds)
        if (
            wants_assets
            and ASSET_MIN_SIDE <= box_width <= ASSET_MAX_SIDE
            and ASSET_MIN_SIDE <= box_height <= ASSET_MAX_SIDE
            # Explicit targets are cropped regardless of the ink heuristic; every
            # other big box still goes through it, so a logo the detector labelled
            # button/text is exported even when the page also has image/iframe boxes.
            and (targeted or sampled_ink_share(image, bounds, fg) < ASSET_INK_MAX)
        ):
            asset_candidates.append((index, bounds))

    fills = []
    for index, bounds, colour in probe_targets:
        found = probe_fill(image, bounds, colour, page_area)
        if found:
            fills.append({"index": index, "bg": as_hex(colour), **found})

    assets = []
    if wants_assets:
        try:
            asset_dir = prepare_asset_dir(request.get("assetDir"))
        except Exception as error:  # noqa: BLE001 - a bad asset dir only loses crops
            asset_dir = None
            warnings.append("asset-dir-unusable: " + " ".join(str(error).split())[:160])
        assets = export_assets(image, asset_candidates, asset_dir, warnings)

    lines = []
    engine_name = "none"
    tier = pick_tier(str(request.get("engine") or "auto"))
    if request.get("skipOcr") is True:
        warnings.append("ocr-skipped-by-request")
    elif not tier:
        warnings.append("offline-ocr-not-provisioned: colours and geometry only")
    else:
        try:
            if tier not in _verified:
                try:
                    from pdf_ocr_models import verify

                    verify((tier,))
                except ImportError:
                    warnings.append("ocr-model-hash-verification-unavailable")
                _verified.add(tier)
            lines = ocr_lines(image_path, tier)
            engine_name = "ppocrv6-" + tier
        except Exception as error:  # noqa: BLE001 - degrade, never fake text
            warnings.append("ocr-failed: " + " ".join(str(error).split())[:160])

    # Tight glyph height per line and the local background/ink pair the fill
    # probe below reuses; both come from one region sample per OCR line.
    line_colours = []
    for line in lines[:MAX_LINES]:
        bounds = [int(v) for v in line["box"]]
        bg, fg = region_colours(image, bounds, page_rgb)
        line_colours.append((bg, fg))
        line["textHeight"] = text_ink_height(image, bounds, bg)

    # Text that detection missed entirely (common for inputs and small labels)
    # still gets a fill probe, keyed by its OCR line index.
    line_fills = []
    for line_index, line in enumerate(lines[:MAX_LINES]):
        if len(line_fills) >= MAX_FILLS:
            break
        bounds = [int(v) for v in line["box"]]
        if any(bounds[0] >= b[0] and bounds[1] >= b[1] and bounds[2] <= b[2] and bounds[3] <= b[3] for b in valid_bounds):
            continue
        bg, fg = line_colours[line_index]
        found = probe_fill(image, bounds, bg, page_area)
        if found:
            line_fills.append({"index": line_index, "bg": as_hex(bg), "fg": as_hex(fg), **found})

    return {
        "status": "ok",
        "width": width,
        "height": height,
        "background": background,
        "palette": palette,
        "regions": regions,
        "fills": fills,
        "assets": assets,
        "lineFills": line_fills,
        "lines": lines,
        "engine": engine_name,
        "warnings": warnings,
    }


def run() -> int:
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        print(json.dumps(fail("invalid_input", "Request exceeds 64 KiB.")))
        return 0
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        print(json.dumps(fail("invalid_input", "Request must be UTF-8 JSON.")))
        return 0
    try:
        reply = main(request)
    except Exception as error:  # noqa: BLE001 - keep the worker contract stable
        reply = fail("analysis_failed", " ".join(str(error).split())[:300])
    print(json.dumps(reply, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(run())
