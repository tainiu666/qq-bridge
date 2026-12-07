#!/usr/bin/env python
"""出图细节审核拼版：九宫格 + FACE + CROTCH + HAND 手部放大，共 13 块。
用法: python tools/audit_sheet.py <图片> [--out refs/pick/audit_x.jpg] [--face 0.02:0.20]
每块都由原图 1:1 裁切后放大，用于人工核对多手、断指、脚趾、结构、皮肤细节。
HAND 块是专门用来数指头的：--hands=x1,y1,x2,y2;... 传预筛的手框，不传就给左右两块固定区。
2026-12-05 加：以前只有九宫格+FACE+CROTCH，六根手指看不出来。
"""
import sys, os
from PIL import Image, ImageDraw

def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    if not args:
        print('usage: audit_sheet.py <image> [--out path]'); return 1
    src = args[0]
    out = 'refs/pick/audit_sheet.jpg'
    face = (0.02, 0.22)
    for a in sys.argv[1:]:
        if a.startswith('--out='): out = a.split('=',1)[1]
        if a.startswith('--face='):
            v = a.split('=',1)[1].split(':')
            face = (float(v[0]), float(v[1]))
    im = Image.open(src).convert('RGB')
    W, H = im.size
    cell = 460
    tiles = []
    # 九宫格
    for ry in range(3):
        for rx in range(3):
            box = (int(W*rx/3), int(H*ry/3), int(W*(rx+1)/3), int(H*(ry+1)/3))
            t = im.crop(box).resize((cell, cell), Image.LANCZOS)
            tiles.append(('g%d%d' % (rx, ry), t))
    # 脸部
    fh = min(1.0, face[1])
    fb = (int(W*0.18), int(H*face[0]), int(W*0.82), int(H*fh))
    tiles.append(('FACE', im.crop(fb).resize((cell, cell), Image.LANCZOS)))
    # 裆部（画面中下方）
    cb = (int(W*0.28), int(H*0.55), int(W*0.72), int(H*0.92))
    tiles.append(('CROTCH', im.crop(cb).resize((cell, cell), Image.LANCZOS)))
    # 手部放大（2026-12-05 加）：指头几根机器数不了，必须给能数的图。
    # 优先用预筛给的真实手框 --hands=x1,y1,x2,y2;... ；没给就补左右两块固定区。
    hands = []
    for a in sys.argv[1:]:
        if a.startswith('--hands='):
            for seg in a.split('=', 1)[1].split(';'):
                v = [float(x) for x in seg.split(',') if x.strip() != '']
                if len(v) == 4:
                    hands.append(tuple(v))
    if not hands:
        hands = [(int(W*0.02), int(H*0.36), int(W*0.42), int(H*0.84)),
                 (int(W*0.58), int(H*0.36), int(W*0.98), int(H*0.84))]
    for n, (x1, y1, x2, y2) in enumerate(hands[:4], 1):
        bw, bh = x2 - x1, y2 - y1
        # 四周留 25% 余量，避免手指被框边切掉
        hb = (max(0, int(x1 - bw*0.25)), max(0, int(y1 - bh*0.25)),
              min(W, int(x2 + bw*0.25)), min(H, int(y2 + bh*0.25)))
        tiles.append(('HAND%d' % n, im.crop(hb).resize((cell, cell), Image.LANCZOS)))
    cols = 4
    rows = (len(tiles) + cols - 1) // cols
    sh = Image.new('RGB', (cols*cell, rows*cell), (16,16,16))
    d = ImageDraw.Draw(sh)
    for n, (lab, t) in enumerate(tiles):
        x, y = (n % cols)*cell, (n // cols)*cell
        sh.paste(t, (x, y))
        d.rectangle([x, y, x+82, y+20], fill=(0,0,0))
        d.text((x+4, y+5), lab, fill=(255,255,0))
    os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
    sh.save(out, quality=93)
    print('AUDIT=%s SIZE=%s TILES=%d' % (os.path.abspath(out), sh.size, len(tiles)))
    return 0

sys.exit(main())
