#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""img_compare.py —— 出图身份自检：把「生成的图」和「官方参考图」并排拼一张，
再给出两边主色调，供模型用眼睛核对身份（发色/瞳色/发饰/服饰纹样/换具/体型）。
用法:
  python tools/img_compare.py --gen refs/out/xxx.png --ref http(s)://... 或 本地路径 --json
输出 JSON: {ok, composite, gen:[w,h], ref:[w,h], gen_colors:[..], ref_colors:[..], preview(b64 jpeg)}
"""
import argparse, base64, io, json, os, sys, time, urllib.request

try:
    from PIL import Image, ImageDraw
except Exception:
    Image = None
    ImageDraw = None

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUTDIR = os.path.join(ROOT, "refs", "out")
MAX_REF_BYTES = 12 * 1024 * 1024

def _lanczos():
    try:
        return Image.Resampling.LANCZOS
    except AttributeError:
        return Image.LANCZOS

def load_image(src):
    s = str(src).strip()
    if s.startswith("http://") or s.startswith("https://"):
        req = urllib.request.Request(s, headers={"User-Agent": UA, "Accept": "image/*,*/*"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = resp.read(MAX_REF_BYTES + 1)
        if len(data) > MAX_REF_BYTES:
            raise SystemExit("参考图太大（>12MB）")
        im = Image.open(io.BytesIO(data))
    else:
        if not os.path.isfile(s):
            raise SystemExit("找不到图片：%s" % s)
        im = Image.open(s)
    return im.convert("RGB")

def fit_h(im, h):
    w, hh = im.size
    if hh <= 0:
        return im
    nw = max(1, int(round(w * (h / float(hh)))))
    return im.resize((nw, h), _lanczos())

def top_colors(im, n=3):
    small = im.resize((96, 96))
    q = small.quantize(colors=n, method=0)
    pal = q.getpalette() or []
    counts = q.getcolors(96 * 96) or []
    counts.sort(reverse=True)
    out = []
    for cnt, idx in counts[:n]:
        r = pal[idx * 3]; g = pal[idx * 3 + 1]; b = pal[idx * 3 + 2]
        out.append("#%02x%02x%02x" % (r, g, b))
    return out

def preview_b64(im, limit=960):
    x = im.copy()
    x.thumbnail((limit, limit), _lanczos())
    buf = io.BytesIO()
    x.save(buf, format="JPEG", quality=88)
    return base64.b64encode(buf.getvalue()).decode("ascii")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gen", required=True)
    ap.add_argument("--ref", required=True)
    ap.add_argument("--out")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if Image is None:
        print(json.dumps({"ok": False, "error": "PIL 不可用"}))
        return 1
    try:
        H = 1024
        g = fit_h(load_image(a.gen), H)
        r = fit_h(load_image(a.ref), H)
        gap = 16
        W = g.size[0] + gap + r.size[0]
        canvas = Image.new("RGB", (W, H + 30), (245, 245, 245))
        canvas.paste(g, (0, 30))
        canvas.paste(r, (g.size[0] + gap, 30))
        d = ImageDraw.Draw(canvas)
        d.text((6, 9), "GEN (your output)", fill=(20, 60, 160))
        d.text((g.size[0] + gap + 6, 9), "REF (official)", fill=(20, 140, 60))
        d.line([(g.size[0] + gap // 2, 0), (g.size[0] + gap // 2, H + 30)], fill=(180, 180, 180), width=2)
        os.makedirs(OUTDIR, exist_ok=True)
        out = a.out or os.path.join(OUTDIR, "compare_%d.jpg" % int(time.time() * 1000))
        canvas.save(out, format="JPEG", quality=90)
        res = {"ok": True, "composite": out, "gen": list(g.size), "ref": list(r.size),
               "gen_colors": top_colors(g), "ref_colors": top_colors(r), "preview": preview_b64(canvas)}
        print(json.dumps(res, ensure_ascii=False))
        return 0
    except SystemExit as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 1
    except Exception as e:
        print(json.dumps({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}))
        return 1

if __name__ == "__main__":
    sys.exit(main())
