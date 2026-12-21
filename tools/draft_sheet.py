#!/usr/bin/env python3
"""Blind multi-draft contact sheet for picking an art variant.

Public API:
    make_sheet(rows, out_dir) -> absolute path to a unique JPEG

rows is a 1..6 item list of {path, seed, review}; review scores/metadata are
accepted but never drawn, so the sheet stays blind. Optional pixel boxes may be
supplied as faceBoxes/handBoxes (or faces/hands) on a row or its review. When a
kind is absent, qa.prescreen(path) is consulted read-only if available. Missing
or invalid boxes produce an explicit empty slot; no crop is ever invented.
Full images and face/hand crops each share one scale and keep their aspect ratio.
"""
import argparse
import json
import math
import os
import sys
import tempfile
import time

from PIL import Image, ImageDraw, ImageFont

LABELS = "ABCDEF"
MAX_DRAFTS = 6
MAX_SIDE = 1600
MARGIN = 12
GAP = 8
COL_W = 248
FULL_H = 300
DETAIL = 248
HEADER_H = 40
BAR_H = 22
MAX_FACES = 2
MAX_HANDS = 2
BG = (18, 18, 18)
SLOT = (42, 42, 42)
TEXT = (235, 235, 235)
DIM = (130, 130, 130)
ACCENT = (255, 225, 80)
FACE_KEYS = ("faceBoxes", "face_boxes", "faces")
HAND_KEYS = ("handBoxes", "hand_boxes", "hands")


def _font(size):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _load_rgb(path):
    with Image.open(path) as im:
        return im.convert("RGB")


def _explicit_boxes(row, keys):
    """Return (was_given, raw_value), checking row first, then review."""
    for source in (row, row.get("review")):
        if not isinstance(source, dict):
            continue
        for key in keys:
            if key in source:
                return True, source[key]
    return False, None


def _prescreen(path):
    try:
        import qa
        fn = getattr(qa, "prescreen", None)
        if not callable(fn):
            return {}
        result = fn(path)
    except Exception:
        return {}
    return result if isinstance(result, dict) else {}


def _pre_value(result, keys):
    for source in (result, result.get("review")):
        if isinstance(source, dict):
            for key in keys:
                if key in source:
                    return source[key]
    return None


def _box_list(raw, width, height):
    """Keep only finite, real pixel boxes that intersect the image."""
    if not isinstance(raw, (list, tuple)):
        return []
    boxes = []
    for item in raw:
        if isinstance(item, dict):
            if "box" in item:
                item = item["box"]
            elif "bbox" in item:
                item = item["bbox"]
            elif all(k in item for k in ("x1", "y1", "x2", "y2")):
                item = [item[k] for k in ("x1", "y1", "x2", "y2")]
        if not isinstance(item, (list, tuple)) or len(item) < 4:
            continue
        try:
            x1, y1, x2, y2 = (float(v) for v in item[:4])
        except (TypeError, ValueError):
            continue
        if not all(math.isfinite(v) for v in (x1, y1, x2, y2)):
            continue
        x1 = max(0.0, min(float(width), x1))
        y1 = max(0.0, min(float(height), y1))
        x2 = max(0.0, min(float(width), x2))
        y2 = max(0.0, min(float(height), y2))
        box = (int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2)))
        if box[2] > box[0] and box[3] > box[1]:
            boxes.append(box)
    return boxes


def _padded_box(box, width, height):
    x1, y1, x2, y2 = box
    dx, dy = (x2 - x1) * 0.25, (y2 - y1) * 0.25
    return (max(0, int(x1 - dx)), max(0, int(y1 - dy)),
            min(width, int(x2 + dx)), min(height, int(y2 + dy)))


def _paste_fit(canvas, image, x, y, width, height, scale):
    rw = max(1, min(width, int(round(image.width * scale))))
    rh = max(1, min(height, int(round(image.height * scale))))
    resampling = getattr(Image, "Resampling", Image).LANCZOS
    canvas.paste(image.resize((rw, rh), resampling),
                 (x + (width - rw) // 2, y + (height - rh) // 2))


def _center_text(draw, x, y, text, font, fill):
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    draw.text((x - (right - left) / 2 - left, y - (bottom - top) / 2 - top),
              text, font=font, fill=fill)


def _section_height(kind):
    return BAR_H + (FULL_H if kind == "full" else DETAIL)


def make_sheet(rows, out_dir):
    """Build a blind A-F comparison sheet and return its absolute JPEG path."""
    if not isinstance(rows, (list, tuple)):
        raise TypeError("rows must be a list of 1..6 draft rows")
    rows = list(rows)
    if not 1 <= len(rows) <= MAX_DRAFTS:
        raise ValueError("rows must contain 1..%d drafts" % MAX_DRAFTS)

    paths, images, sizes = [], [], []
    for row in rows:
        if not isinstance(row, dict):
            raise TypeError("each row must be an object")
        raw_path = row.get("path")
        if not isinstance(raw_path, (str, os.PathLike)):
            raise ValueError("each row needs a path")
        path = os.path.abspath(os.fspath(raw_path))
        try:
            image = _load_rgb(path)
        except Exception as exc:
            raise ValueError("cannot read draft %s: %s" % (path, exc)) from exc
        paths.append(path)
        images.append(image)
        sizes.append(image.size)

    faces_by_row, hands_by_row = [], []
    for row, path, (width, height) in zip(rows, paths, sizes):
        face_given, face_raw = _explicit_boxes(row, FACE_KEYS)
        hand_given, hand_raw = _explicit_boxes(row, HAND_KEYS)
        pre = {} if face_given and hand_given else _prescreen(path)
        if not face_given:
            face_raw = _pre_value(pre, FACE_KEYS)
        if not hand_given:
            hand_raw = _pre_value(pre, HAND_KEYS)
        faces_by_row.append(_box_list(face_raw, width, height)[:MAX_FACES])
        hands_by_row.append(_box_list(hand_raw, width, height)[:MAX_HANDS])

    face_crops, hand_crops = [], []
    for image, (width, height), faces, hands in zip(images, sizes, faces_by_row, hands_by_row):
        face_crops.append([image.crop(_padded_box(b, width, height)) for b in faces])
        hand_crops.append([image.crop(_padded_box(b, width, height)) for b in hands])

    full_scale = min(COL_W / max(w for w, _ in sizes),
                     FULL_H / max(h for _, h in sizes))
    all_crops = [crop for group in face_crops + hand_crops for crop in group]
    detail_scale = (min(DETAIL / max(c.width for c in all_crops),
                        DETAIL / max(c.height for c in all_crops)) if all_crops else 1.0)

    sections = [("full", 0)]
    sections += [("face", i) for i in range(max((len(v) for v in face_crops), default=0))]
    sections += [("hand", i) for i in range(max((len(v) for v in hand_crops), default=0))]
    count = len(rows)
    sheet_w = 2 * MARGIN + count * COL_W + (count - 1) * GAP
    sheet_h = (2 * MARGIN + HEADER_H + GAP * (len(sections) - 1)
               + sum(_section_height(kind) for kind, _ in sections))
    if sheet_w > MAX_SIDE or sheet_h > MAX_SIDE:
        raise ValueError("sheet exceeds %dpx bound: %dx%d" % (MAX_SIDE, sheet_w, sheet_h))

    sheet = Image.new("RGB", (sheet_w, sheet_h), BG)
    draw = ImageDraw.Draw(sheet)
    font_big, font_mid, font_small = _font(24), _font(14), _font(12)
    for i in range(count):
        x = MARGIN + i * (COL_W + GAP)
        draw.rectangle([x, MARGIN, x + COL_W - 1, MARGIN + HEADER_H - 1], fill=(0, 0, 0))
        _center_text(draw, x + COL_W / 2, MARGIN + HEADER_H / 2, LABELS[i], font_big, ACCENT)

    y = MARGIN + HEADER_H
    for kind, index in sections:
        tile_h = FULL_H if kind == "full" else DETAIL
        for i in range(count):
            x = MARGIN + i * (COL_W + GAP)
            draw.rectangle([x, y, x + COL_W - 1, y + BAR_H - 1], fill=(0, 0, 0))
            title = "FULL" if kind == "full" else "%s %d" % (kind.upper(), index + 1)
            draw.text((x + 6, y + 4), title, font=font_small, fill=TEXT)
            tile_y = y + BAR_H
            draw.rectangle([x, tile_y, x + COL_W - 1, tile_y + tile_h - 1], fill=SLOT)
            if kind == "full":
                _paste_fit(sheet, images[i], x, tile_y, COL_W, tile_h, full_scale)
                continue
            crops = face_crops[i] if kind == "face" else hand_crops[i]
            if index < len(crops):
                _paste_fit(sheet, crops[index], x, tile_y, COL_W, tile_h, detail_scale)
            else:
                draw.rectangle([x + 4, tile_y + 4, x + COL_W - 5, tile_y + tile_h - 5],
                               outline=(62, 62, 62))
                _center_text(draw, x + COL_W / 2, tile_y + tile_h / 2, "no box", font_mid, DIM)
        y += _section_height(kind) + GAP

    out_dir = os.path.abspath(os.fspath(out_dir))
    os.makedirs(out_dir, exist_ok=True)
    fd, out_path = tempfile.mkstemp(
        prefix="draft-sheet-%s-" % time.strftime("%Y%m%d-%H%M%S"),
        suffix=".jpg", dir=out_dir)
    os.close(fd)
    try:
        sheet.save(out_path, format="JPEG", quality=92, optimize=True)
    except Exception:
        try:
            os.unlink(out_path)
        except OSError:
            pass
        raise
    return os.path.abspath(out_path)


def _main(argv=None):
    parser = argparse.ArgumentParser(description="Build a blind draft comparison sheet")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--json", help="rows JSON file (default: stdin)")
    args = parser.parse_args(argv)
    if args.json and args.json != "-":
        with open(args.json, encoding="utf-8") as handle:
            rows = json.load(handle)
    else:
        rows = json.load(sys.stdin)
    print(make_sheet(rows, args.out))
    return 0


if __name__ == "__main__":
    sys.exit(_main())
