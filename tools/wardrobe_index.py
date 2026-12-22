# -*- coding: utf-8 -*-
"""扫描 F:\\ai\\originals 服装/姿势参考库，生成索引 + 缩略图。"""
import tempfile
import os, re, json, sys, time, colorsys


def palette_mode():
    if "QQB_PALETTE_MODE" in os.environ:
        return os.environ["QQB_PALETTE_MODE"]
    flag = os.path.join(ROOT, "state", "performance", "native-palette.enabled")
    return "native" if os.environ.get("QQ_BRIDGE_TEST_LIVE") != "0" and os.path.isfile(flag) else "python"


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
try:
    from PIL import Image
except ModuleNotFoundError as exc:
    # refs_watch can be running under the TTS venv without Pillow. Delegate
    # just the CLI build to the local DSH Python, keeping the watcher's env.
    if exc.name != "PIL" or __name__ != "__main__" or palette_mode() != "native":
        raise
    import subprocess
    python = os.path.join(os.path.expanduser("~"), ".dsh", "dsh-runtimes",
                          "dsh-primary-runtime", "dependencies", "python", "python.exe")
    if not os.path.isfile(python) or os.path.samefile(python, sys.executable):
        raise
    sys.exit(subprocess.call([python, "-B", os.path.abspath(__file__), *sys.argv[1:]],
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refs_index_util import search_text

# 兼容 refs_watch 对临时目录重建：可用环境变量覆盖源目录/输出目录，默认行为不变。
SRC = os.environ.get("REFS_WARDROBE_SRC") or r"F:\ai\originals"
OUT = os.environ.get("REFS_OUT") or os.path.join(ROOT, "refs")
THUMBS = os.path.join(OUT, "thumbs")
os.makedirs(THUMBS, exist_ok=True)

OUTFIT = {
    "SPR": ("spring", "春装"), "SUM": ("summer", "夏装"),
    "AUT": ("autumn", "秋装"), "WIN": ("winter", "冬装"),
    "SXY": ("sexy", "性感"), "LNG": ("lingerie", "内衣"),
    "SWM": ("swim", "泳装"), "PTY": ("party", "派对"),
}
POSE = {
    "full_single": ("pose_full", "全身单人"),
    "full_sexy": ("pose_sexy", "全身性感"),
    "upper80v2": ("pose_upper", "上半身"),
    "pair60": ("pose_pair", "双人互动"),
}
VIEW_CN = {"front": "正面", "side": "侧面", "diag": "斜45", "low": "低角度", "high": "高角度"}

RE_OUTFIT = re.compile(r"^(SPR|SUM|AUT|WIN|SXY|LNG|SWM|PTY)-(\d+)\.png$", re.I)
RE_POSE = re.compile(r"^(full_single|full_sexy|upper80v2|pair60)_P(\d+)_(front|side|diag|low|high)\.png$", re.I)
RE_PORTRAIT = re.compile(r"^f[0-9a-f]{8,}\.png$", re.I)


def rgb2hsv(r, g, b):
    return colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)


def cn_color(h, s, v):
    hd = h * 360
    tone = ""
    if v < 0.30:
        tone = "黑" if s < 0.45 else "暗"
        if s >= 0.45 and hd < 60:
            tone = "深棕"
        return tone if tone else "黑"
    if s < 0.10:
        if v < 0.20: return "黑"
        if v < 0.42: return "深灰"
        if v < 0.68: return "灰"
        if v < 0.88: return "浅灰"
        return "白"
    if s < 0.22 and v > 0.80:
        return "米白"
    if hd < 15 or hd >= 345: base = "红"
    elif hd < 32: base = "橙"
    elif hd < 48: base = "棕"
    elif hd < 68: base = "黄"
    elif hd < 95: base = "黄绿"
    elif hd < 150: base = "绿"
    elif hd < 185: base = "青"
    elif hd < 205: base = "青蓝"
    elif hd < 250: base = "蓝"
    elif hd < 285: base = "紫"
    elif hd < 320: base = "紫红"
    else: base = "粉"
    if base == "红" and s < 0.45 and v > 0.72:
        base = "粉"
    if v < 0.55 and base not in ("棕",):
        return "深" + base
    if v > 0.82 and s < 0.45:
        return "浅" + base
    return base


def palette(im, y0=0.0, y1=1.0):
    """排除背景后取前 3 主色。返回 [(hex, ratio, 中文名)]"""
    small = im.convert("RGB").resize((64, 96), Image.Resampling.BILINEAR)
    px = list(small.getdata())
    W, H = 64, 96
    corners = [px[0], px[W - 1], px[(H - 1) * W], px[(H - 1) * W + W - 1]]
    bg = tuple(sum(c[k] for c in corners) / 4.0 for k in range(3))
    buckets = {}
    total = 0
    ya, yb = int(y0 * H), max(int(y0 * H) + 1, int(y1 * H))
    for y in range(ya, min(yb, H)):
        for x in range(W):
            p = px[y * W + x]
            h, s, v = rgb2hsv(*p)
            d = ((p[0] - bg[0]) ** 2 + (p[1] - bg[1]) ** 2 + (p[2] - bg[2]) ** 2) ** 0.5
            if d < 18 or (s < 0.14 and v > 0.60):
                continue
            # 极暗阴影归并，避免噪点
            key = (int(h * 12) % 12, min(int(s * 4), 3), min(int(v * 4), 3))
            acc = buckets.get(key)
            if acc is None:
                buckets[key] = [1, p[0], p[1], p[2]]
            else:
                acc[0] += 1
                acc[1] += p[0]; acc[2] += p[1]; acc[3] += p[2]
            total += 1
    if not total:
        return []
    items = sorted(buckets.values(), key=lambda a: -a[0])[:3]
    out = []
    for n, r, g, b in items:
        if n / total < 0.06:
            continue
        rr, gg, bb = int(r / n), int(g / n), int(b / n)
        h, s, v = rgb2hsv(rr, gg, bb)
        out.append(("#%02X%02X%02X" % (rr, gg, bb), round(n / total, 3), cn_color(h, s, v)))
    return out


CACHE_FILE = os.path.join(OUT, "palette_cache.json")


def load_palette_cache():
    """读色板缓存；缺失/损坏/非对象一律当空缓存重建。"""
    try:
        with open(CACHE_FILE, encoding="utf-8") as fp:
            data = json.load(fp)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def atomic_output(path, render):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    os.close(fd)
    try:
        render(tmp)
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def save_json(path, data):
    def render(tmp):
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(data, fp, ensure_ascii=False, separators=(",", ":"))
    atomic_output(path, render)


def save_palette_cache(cache):
    save_json(CACHE_FILE, cache)


def write_thumb_atomic(im, thumb):
    def render(tmp):
        t = im.convert("RGB")
        t.thumbnail((300, 300), Image.Resampling.LANCZOS)
        t.save(tmp, "JPEG", quality=82, optimize=True)
    atomic_output(thumb, render)


def source_version(path):
    st = os.stat(path)
    return [2, os.path.abspath(path), st.st_size, st.st_mtime_ns, st.st_ino]


def cached_palette(cache, stem, path, im, need_hair=False, worker=None):
    """按(size,mtime_ns)复用色板；版本不符或条目残缺则重算。"""
    ver = source_version(path)
    old = cache.get(stem)
    if isinstance(old, dict) and old.get("ver") == ver:
        pal = old.get("pal")
        def valid(rows):
            return isinstance(rows, list) and all(isinstance(v, (tuple, list)) and len(v) == 3 for v in rows)
        if valid(pal) and (not need_hair or valid(old.get("hair"))):
            return pal, old.get("hair")
    if im is None:
        # Warm thumbnail with a missing or malformed palette.
        with Image.open(path) as reopened:
            return cached_palette(cache, stem, path, reopened, need_hair, worker)
    def compute(hair):
        def original():
            return palette(im, 0.0, 0.34) if hair else palette(im)
        return worker.compute(im, hair, original) if worker else original()
    if need_hair and worker:
        pal, hair = worker.compute_pair(im, lambda: (palette(im), palette(im, 0.0, 0.34)))
    else:
        pal = compute(False)
        hair = compute(True) if need_hair else None
    cache[stem] = {"ver": ver, "pal": pal}
    if need_hair:
        cache[stem]["hair"] = hair
    return pal, hair


def color_label(r, g, b):
    return cn_color(*rgb2hsv(r, g, b))


def main():
    mode = palette_mode()
    worker = None
    if mode in ("native", "shadow"):
        from native_palette import NativePalette
        worker = NativePalette(color_label, mode)
    try:
        return build_index(worker)
    finally:
        if worker:
            worker.close()
            stats = worker.snapshot()
            print("palette mode=%s calls=%d fallbacks=%d" %
                  (mode, stats["calls"], stats["fallbacks"]), file=sys.stderr)


def build_index(worker=None):
    names = [f for f in os.listdir(SRC) if f.lower().endswith(".png")]
    names.sort()
    entries = []
    cache = load_palette_cache()
    stats = {}
    t0 = time.time()
    done = 0
    for f in names:
        mo = RE_OUTFIT.match(f)
        mp = RE_POSE.match(f)
        mf = RE_PORTRAIT.match(f)
        if not mo and not mp and not mf:
            continue
        stem = f[:-4]
        thumb = os.path.join(THUMBS, stem + ".jpg")
        im = None
        before = len(entries)
        try:
            path = os.path.join(SRC, f)
            version = source_version(path)
            old = cache.get(stem)
            if not isinstance(old, dict):
                old = {}
            size = old.get("dimensions")
            valid_thumb = (old.get("thumb") == version and os.path.isfile(thumb)
                           and os.path.getsize(thumb) == old.get("thumb_bytes", 0) > 0)
            if (valid_thumb and isinstance(size, list) and len(size) == 2
                    and all(type(v) is int and v > 0 for v in size)):
                w, h = size
            else:
                im = Image.open(path)
                w, h = im.size
                if not valid_thumb:
                    write_thumb_atomic(im, thumb)
            if mo:
                code = mo.group(1).upper()
                kind, cn = OUTFIT[code]
                pal, _ = cached_palette(cache, stem, path, im, worker=worker)
                entries.append({
                    "n": stem, "k": kind, "c": cn, "i": int(mo.group(2)),
                    "w": w, "h": h, "pal": [list(p) for p in pal],
                    "tag": pal[0][2] if pal else "",
                })
            else:
                if mf:
                    pal, hair = cached_palette(cache, stem, path, im, True, worker=worker)
                    entries.append({
                        "n": stem, "k": "face", "c": "人像面部",
                        "w": w, "h": h, "pal": [list(p) for p in pal],
                        "hair": [list(p) for p in hair],
                        "tag": hair[0][2] if hair else (pal[0][2] if pal else ""),
                    })
                    st = stats.setdefault("face", {"cn": "人像面部", "n": 0})
                    st["n"] += 1
                else:
                    raw = mp.group(1).lower()
                    kind, cn = POSE[raw]
                    view = mp.group(3).lower()
                    entries.append({
                        "n": stem, "k": kind, "c": cn, "i": int(mp.group(2)),
                        "nm": stem, "cls": cn,
                        "v": view, "vc": VIEW_CN[view], "w": w, "h": h,
                    })
                    st = stats.setdefault(kind, {"cn": cn, "n": 0})
                    st["n"] += 1
            if version != source_version(path):
                cache.pop(stem, None)
                raise RuntimeError("source changed during indexing")
            if not isinstance(cache.get(stem), dict):
                cache[stem] = {}
            cache[stem]["thumb"] = version
            cache[stem]["dimensions"] = [w, h]
            cache[stem]["thumb_bytes"] = os.path.getsize(thumb)
        except Exception as e:
            if len(entries) > before:
                rejected = entries.pop()
                if rejected["k"] in stats:
                    stats[rejected["k"]]["n"] -= 1
            cache.pop(stem, None)
            print("ERR", f, e, file=sys.stderr)
        finally:
            if im is not None:
                im.close()
        done += 1
        if done % 300 == 0:
            print("...%d/%d  %.0fs" % (done, len(names), time.time() - t0), flush=True)

    try:
        save_palette_cache({e["n"]: cache[e["n"]] for e in entries if e["n"] in cache})
    except OSError as exc:
        print("palette cache unavailable", exc, file=sys.stderr)
    for entry in entries:
        entry["srch"] = search_text(entry)

    data = {"src": SRC, "count": len(entries), "series": stats, "items": entries}
    save_json(os.path.join(OUT, "wardrobe_index.json"), data)

    # 人类可读摘要
    lines = ["# 参考图库索引（自动生成）", "",
             "源目录：`%s`（工作区软链：`refs/wardrobe`）" % SRC,
             "缩略图：`refs/thumbs/<文件名>.jpg`", "",
             "| 系列 | 中文 | 数量 | 命名 | 说明 |", "|---|---|---|---|---|"]
    code_of = {v[0]: k for k, v in OUTFIT.items()}
    code_of.update({v[0]: k for k, v in POSE.items()})
    for k, v in sorted(stats.items()):
        if k == "face":
            lines.append("| face | 人像面部 | %d | `f<12位hex>` | 真人近景肖像 1122x1402，浅灰底 |" % v["n"])
        elif k.startswith("pose"):
            lines.append("| %s | %s | %d | `%s_P###_(front\\|side\\|diag\\|low\\|high)` | 姿势线稿多视角 900x1200 |"
                         % (k, v["cn"], v["n"], code_of[k]))
        else:
            lines.append("| %s | %s | %d | `%s-####` | 无头人台服装全身 1366x2048 |"
                         % (k, v["cn"], v["n"], code_of[k]))
    # 颜色分布
    lines += ["", "## 主色分布（服装色 / 人像发色）", ""]
    colstats = {}
    for e in entries:
        if "pal" in e and e["pal"]:
            colstats.setdefault(e["c"], {}).setdefault(e["tag"], 0)
            colstats[e["c"]][e["tag"]] += 1
    for c in sorted(colstats):
        tops = sorted(colstats[c].items(), key=lambda a: -a[1])[:10]
        lines.append("- **%s**：%s" % (c, "，".join("%s×%d" % (k, v) for k, v in tops)))
    with open(os.path.join(OUT, "WARDROBE.md"), "w", encoding="utf-8") as fp:
        fp.write("\n".join(lines) + "\n")
    print("OK", len(entries), "entries", "%.0fs" % (time.time() - t0))


if __name__ == "__main__":
    main()
