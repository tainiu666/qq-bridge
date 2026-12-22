#!/usr/bin/env python
"""出图细节审核拼版：九宫格、固定分区和按检测数量放大的 FACE / HAND。
用法: python tools/audit_sheet.py <图片> [--out refs/pick/audit_x.jpg] [--face 0.02:0.20]
每块都保留原图比例，留边不拉伸，用于核对结构和局部细节。
--hands=x1,y1,x2,y2;... 传预筛的手框。TOP / LOWER / SIDE 是固定分区，不代表检测结果。
"""
import sys, os, re
from PIL import Image, ImageDraw, ImageOps
from draw_metadata import png_positive_text


def tile(im, box, cell=460):
    # Stretching a portrait crop to a square changes the shape of eyes and fingers.
    return ImageOps.pad(im.crop(box), (cell, cell), method=Image.LANCZOS, color=(32, 32, 32))


def padded_box(box, width, height):
    x1, y1, x2, y2 = box
    dx, dy = (x2 - x1) * .25, (y2 - y1) * .25
    return (max(0, int(x1 - dx)), max(0, int(y1 - dy)),
            min(width, int(x2 + dx)), min(height, int(y2 + dy)))


def detected_boxes(record, key, width, height):
    boxes = []
    for box in record.get(key) or []:
        if (isinstance(box, list) and len(box) == 4 and all(isinstance(v, (int, float)) for v in box)
                and 0 <= box[0] < box[2] <= width and 0 <= box[1] < box[3] <= height):
            boxes.append(box)
    return boxes[:4]


def full_body_boxes(width, height):
    """Fixed panels, with overlap at the centre. These are not detections."""
    return [
        ("HIPS", (int(.23 * width), int(.31 * height), int(.77 * width), int(.70 * height))),
        ("FEET-L", (0, int(.66 * height), int(.56 * width), height)),
        ("FEET-R", (int(.44 * width), int(.66 * height), width, height)),
    ]

def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    args = [a for a in argv if not a.startswith('--')]
    if not args:
        print('usage: audit_sheet.py <image> [--out path]'); return 1
    src = args[0]
    out = 'refs/pick/audit_sheet.jpg'
    face = (0.02, 0.22)
    for a in argv:
        if a.startswith('--out='): out = a.split('=',1)[1]
        if a.startswith('--face='):
            v = a.split('=',1)[1].split(':')
            face = (float(v[0]), float(v[1]))
    from qa import read_record, file_sha256, hand_box_conflict
    sha = file_sha256(src)
    record = read_record(sha) or {}
    if record.get('sha256') != sha:
        record = {}
    im = Image.open(src).convert('RGB')
    W, H = im.size
    cell = 460
    tiles = []
    # 九宫格
    for ry in range(3):
        for rx in range(3):
            box = (int(W*rx/3), int(H*ry/3), int(W*(rx+1)/3), int(H*(ry+1)/3))
            t = tile(im, box, cell)
            tiles.append(('g%d%d' % (rx, ry), t))
    # 脸部
    fh = min(1.0, face[1])
    fb = (int(W*0.18), int(H*face[0]), int(W*0.82), int(H*fh))
    faces = detected_boxes(record, 'faceBoxes', W, H)
    for a in argv:
        if a.startswith('--face-boxes='):
            raw = [[float(v) for v in b.split(',')] for b in a.split('=', 1)[1].split(';')]
            faces = detected_boxes({'faces': raw}, 'faces', W, H)
    if faces and not any(a.startswith('--face=') for a in argv):
        for n, box in enumerate(faces, 1):
            tiles.append(('FACE%d' % n, tile(im, padded_box(box, W, H), cell)))
    else:
        tiles.append(('TOP', tile(im, fb, cell)))
    # 裆部（画面中下方）
    cb = (int(W*0.28), int(H*0.55), int(W*0.72), int(H*0.92))
    tiles.append(('LOWER', tile(im, cb, cell)))
    # 手部放大（2026-12-05 加）：指头几根机器数不了，必须给能数的图。
    # 优先用预筛给的真实手框 --hands=x1,y1,x2,y2;... ；没给就补左右两块固定区。
    hands = []
    for a in argv:
        if a.startswith('--hands='):
            for seg in a.split('=', 1)[1].split(';'):
                v = [float(x) for x in seg.split(',') if x.strip() != '']
                if len(v) == 4:
                    hands.append(tuple(v))
    if not hands:
        hands = detected_boxes(record, 'handBoxes', W, H)
    # Two side crops can split an exchange right through the object when hands overlap.
    # This is context only, never an extra detection or a change to the QA verdict.
    if '--center' in argv or record.get('handoff') or (len(faces) >= 2 and len(hands) < 2):
        tiles.append(('CENTER', tile(im, (int(W*.26), int(H*.26), int(W*.74), int(H*.76)), cell)))
    hand_label = 'HAND' if hands else 'SIDE'
    if not hands:
        hands = [(int(W*0.02), int(H*0.36), int(W*0.42), int(H*0.84)),
                 (int(W*0.58), int(H*0.36), int(W*0.98), int(H*0.84))]
    scene = png_positive_text(src, scene_only=True)
    for n, box in enumerate(hands[:4], 1):
        candidate = hand_label == 'HAND' and hand_box_conflict(scene, (W, H), [box])
        label = hand_label + str(n) + (' ? FOOT' if candidate else '')
        tiles.append((label, tile(im, padded_box(box, W, H), cell)))
    # LOWER starts below the hips of many seated figures and ends above the toes.
    if re.search(r"\b(?:full[-_ ](?:body|length)|head[-_ ]to[-_ ]toe|feet in frame)\b|全身|从头到脚", scene, re.I):
        for label, box in full_body_boxes(W, H):
            tiles.append((label, tile(im, box, cell)))
    cols = 4
    rows = (len(tiles) + cols - 1) // cols
    sh = Image.new('RGB', (cols*cell, rows*(cell+22)), (16,16,16))
    d = ImageDraw.Draw(sh)
    for n, (lab, t) in enumerate(tiles):
        x, y = (n % cols)*cell, (n // cols)*(cell+22)
        sh.paste(t, (x, y+22))
        d.rectangle([x, y, x+82, y+20], fill=(0,0,0))
        d.text((x+4, y+5), lab, fill=(255,255,0))
    os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
    sh.save(out, quality=93)
    print('AUDIT=%s SIZE=%s TILES=%d' % (os.path.abspath(out), sh.size, len(tiles)))
    print('LABELS=' + ','.join(label for label, _ in tiles))
    print('九宫格按原比例展示，左上 g00、右下 g22。灰边和标签属于拼版。')
    return 0

def serve():
    """One JSON request per line. Keep CLI output off the protocol stream."""
    import contextlib
    import io
    import json
    for line in sys.stdin.buffer:
        try:
            argv = json.loads(line)
            with contextlib.redirect_stdout(io.StringIO()):
                result = {"returncode": main(argv)}
        except Exception as exc:
            result = {"returncode": 1, "error": str(exc)[:200]}
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--worker']:
        serve()
        sys.exit(0)
    sys.exit(main())
