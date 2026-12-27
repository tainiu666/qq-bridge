# -*- coding: utf-8 -*-
"""出图技术自检。按像素检查清晰度、黑白裁切、噪声和硬边，并返回诊断。

用法: python tools/fish_check.py <图片...> [--style monochrome|soft|low_key] [--json]
"""
import argparse
from draw_metadata import png_positive_text
from draw_policy import anime_intent
import sys
import os
import json

import numpy as np
from PIL import Image, ImageFilter, ImageOps, ImageStat

PASS_SCORE = 85.0            # 2026-12-01 与桥接/AGENTS 统一，不再双标
WORK_SIDE = 768          # 指标统一在工作分辨率上量，跨尺寸才可比
STYLES = ("standard", "monochrome", "soft", "low_key")

HINTS = {
    "empty": "检查源图、参考图透明度和生成节点，再出一张。",
    "exposure": "先看底图的曝光。成片才出现过亮或过暗时，减弱二次重绘或检查超分。",
    "contrast": "核对阴影和亮部还有没有纹理。暗调画面可按原要求用 low_key 自检。",
    "blur": "看底图的主体是否清楚。底图清楚时可降低 hires 重绘强度或改用单独超分。底图也糊时先调整镜头和主体大小。",
    "noise": "比较底图和成片。成片才出现彩噪时，可减少细节 LoRA 或换超分模型。",
    "matte": "检查参考图补边和画布比例。已有硬边时可用裁掉硬边的原图重绘。",
    "palette": "核对提示词中的配色与风格 LoRA。明确要求黑白时可用 monochrome 自检。",
    "size": "按原要求核对裁切和细节，尺寸本身不扣分。",
    "sharp": "主体偏软偏糊：提高二次采样步数/hires、或换更清晰的 LoRA；别只靠超分锐化。",
    "detail": "画面偏平：写清材质/光影，减少磨皮类负面，必要时加细节。",
    "banding": "出现色阶断层：降低磨皮/降噪强度，或提高采样步数。",
    "cast": "色偏偏大：核对风格 LoRA 与配色 prompt，别让单一色统治全画面。",
    "hires": "二次采样缩水了：hires 必须 scale>=1.68、steps>=26，别为省时间降参数——这是锯齿的直接来源。",
}


def png_params(path):
    """读 draw_hq2 写进 PNG 文本块的生成参数（旧图没有，返回空字典）。"""
    try:
        from PIL import Image as _I
        with _I.open(path) as im:
            txt = getattr(im, "text", None) or {}
        return {k: v for k, v in txt.items() if str(k).startswith("dsh_") and k != "dsh_parent_positive"}
    except Exception:
        return {}


def png_family(path):
    """认底座：qwen＝写实线，illustrious/wai＝二次元线。读 ComfyUI 的 prompt 块，读不到按二次元。"""
    try:
        from PIL import Image as _I
        with _I.open(path) as im:
            blob = " ".join(str(v) for v in (getattr(im, "text", None) or {}).values()).lower()
    except Exception:
        return "anime"
    if "qwen" not in blob:
        return "anime"
    # 千问也能画二次元：看正向提示词（负面词里往往写着 anime，不能混进来）
    return "anime" if anime_intent(png_positive_text(path, scene_only=True)) else "real"


def load_work(path):
    with Image.open(path) as source:
        stored_style = source.info.get("qq_check_style", "")
        if isinstance(stored_style, str):
            stored_style = stored_style.strip('"')
        oriented = ImageOps.exif_transpose(source)
        visible = 100.0
        if "A" in oriented.getbands() or "transparency" in oriented.info:
            rgba = oriented.convert("RGBA")
            alpha = rgba.getchannel("A")
            visible = 100.0 * sum(alpha.histogram()[13:]) / (rgba.width * rgba.height)
            im = Image.new("RGB", rgba.size, "white")
            im.paste(rgba, mask=alpha)
        else:
            im = oriented.convert("RGB")
    W, H = im.size
    s = WORK_SIDE / float(max(W, H))
    if s < 1:
        im = im.resize((max(1, int(W * s)), max(1, int(H * s))), Image.Resampling.LANCZOS)
    return im, (W, H), visible, stored_style


def edge_connected(mask):
    """4-connected components touching any image border. Uses cv2 when present, else numpy growth."""
    mask = np.asarray(mask, dtype=bool)
    if not mask.any():
        return np.zeros(mask.shape, bool)
    try:
        import cv2
        _n, labels = cv2.connectedComponents(mask.astype(np.uint8), connectivity=4)
        border = np.unique(np.concatenate((labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1])))
        border = border[border > 0]
        return np.isin(labels, border) if border.size else np.zeros(mask.shape, bool)
    except Exception:
        pass
    m = np.zeros(mask.shape, bool)
    m[0, :] = mask[0, :]; m[-1, :] = mask[-1, :]
    m[:, 0] = mask[:, 0]; m[:, -1] = mask[:, -1]
    for _ in range(4000):
        prev = int(m.sum())
        g = m.copy()
        g[1:, :] |= m[:-1, :]; g[:-1, :] |= m[1:, :]
        g[:, 1:] |= m[:, :-1]; g[:, :-1] |= m[:, 1:]
        m = g & mask
        if int(m.sum()) == prev:
            break
    return m


def subject_mask(im):
    """从四边洪泛填充近白背景（>=244），剩下的算主体。没有白底时等于全图。"""
    a = np.asarray(im).astype(np.int16)
    near = a.min(axis=2) >= 244
    if not near.any() or near.all():
        return np.ones(near.shape, bool)
    m = edge_connected(near)
    subj = ~m
    if int(subj.sum()) < 100:
        return np.ones(near.shape, bool)
    return subj


def detail_ratio(gray, pixels):
    """比较结构区域的细边与粗边，保留局部清楚的主体。"""
    near = np.asarray(gray.filter(ImageFilter.GaussianBlur(1)), dtype=np.float32)
    far = np.asarray(gray.filter(ImageFilter.GaussianBlur(3)), dtype=np.float32)
    grid = min(6, *pixels.shape)
    rows, cols = (n // grid for n in pixels.shape)

    def means(values):
        trimmed = values[:grid * rows, :grid * cols]
        return trimmed.reshape(grid, rows, grid, cols).mean(axis=(1, 3))

    fine, coarse = means(np.abs(pixels - near)), means(np.abs(near - far))
    structural = coarse >= 0.55
    if not structural.any():
        return None
    return float(np.percentile(fine[structural] / coarse[structural], 90))


def matte_pct(pixels):
    """识别一对贴边的纯黑/纯白色带，要求两处边界都有大范围的亮度跳变。"""
    def opposite(rows):
        height = len(rows)
        black = rows.max(axis=1) < 12
        white = rows.min(axis=1) > 246
        flat = black if black[0] and black[-1] else white
        if not flat[0] or not flat[-1] or flat.all():
            return 0.0
        first, last = np.flatnonzero(~flat)[[0, -1]]
        sizes = (first, height - 1 - last)
        if min(sizes) < max(2, height * 0.02) or max(sizes) > height * 0.30:
            return 0.0
        band = max(2, round(height * 0.015))
        inner = (rows[first:first + band], rows[last - band + 1:last + 1])
        for strip, outer in zip(inner, (rows[0], rows[-1])):
            if (np.abs(strip - np.median(outer)) >= 22).mean() < 0.52:
                return 0.0
        return sum(sizes) / height

    return (1 - (1 - opposite(pixels)) * (1 - opposite(pixels.T))) * 100


def review_cells(light, gradient):
    """Locate conspicuous areas for visual review only, using audit_sheet's gXY labels."""
    h, w = light.shape
    if min(h, w) < 30:
        return {}
    cells = []
    for y in range(3):
        for x in range(3):
            region = np.s_[max(1, h*y//3):min(h-1, h*(y+1)//3),
                           max(1, w*x//3):min(w-1, w*(x+1)//3)]
            cells.append(("g%d%d" % (x, y), float(light[region].mean()),
                          float(gradient[region].mean())))
    # An off-centre subject, framing foliage or a bright window may be intentional.
    # Only call attention to large differences. These never contribute to the score.
    result = {}
    for key, idx, delta in (("light", 1, 45), ("edges", 2, 6)):
        peak = max(cells, key=lambda c: c[idx])
        median = sorted(c[idx] for c in cells)[4]
        if peak[idx] >= median + delta and (idx == 1 or peak[idx] >= median * 1.8):
            result[key] = peak[0]
    return result


def _band_hue(area):
    hsv = np.asarray(area.convert("HSV"))
    valid = (hsv[:, :, 1] >= 64) & (hsv[:, :, 2] >= 32)
    if valid.mean() < 0.45:
        return None
    # Subtract about the most common hue so red wraps across 0/360.
    degrees = hsv[:, :, 0][valid].astype(np.float32) * (360 / 255)
    peak = np.bincount(((degrees + 7.5) // 15).astype(int) % 24).argmax() * 15
    delta = (degrees - peak + 180) % 360 - 180
    near = np.abs(delta) <= 25
    if near.mean() < 0.90:
        return None
    return round(float(peak + delta[near].mean())) % 360


def edge_samples(im):
    """Two upper-edge samples in degrees, plus a curtain-only fallback."""
    w, h = im.size
    if min(w, h) < 96:
        return None, None

    def pair(inset, width):
        return [_band_hue(im.crop((x, h // 12, x + width, h * 5 // 11)))
                for x in (inset, w - inset - width)]

    wide = pair(w // 40, w // 8)
    if None not in wide:
        return wide, None
    # A curtain can be narrower than the sample. Require one independent
    # wide-band match as well, to avoid treating a thin border as the scene.
    if wide.count(None) == 1:
        narrow = pair(w // 80, w // 25)
        anchor = next(hue for hue in wide if hue is not None)
        if None not in narrow and all(abs((v - anchor + 180) % 360 - 180) <= 20 for v in narrow):
            return None, narrow
    return None, None


def side_hues(im):
    return edge_samples(im)[0]


def portrait_top_edge(im):
    """Sample a uniform backdrop and flag a contrasting shape crossing its top edge."""
    w, h = im.size
    if min(w, h) < 96:
        return None
    strip = np.asarray(im.crop((0, 0, w, max(2, h // 400))).convert("RGB"), dtype=np.int16)
    corners = np.concatenate((strip[:, :w // 12], strip[:, -w // 12:]), axis=1)
    color = np.median(corners, axis=(0, 1))
    if np.percentile(np.abs(corners - color), 95) > 15:
        return None
    contrast = np.max(np.abs(strip[:, w // 8:7 * w // 8] - color), axis=2)
    hit = np.all(contrast > 38, axis=0)
    return {"rgb": [int(v) for v in color], "touch": bool(hit.sum() >= w * .025)}



def exposure_points(mean, floor):
    # Score the distance outside the accepted interval. The old distance to 140
    # instantly removed all 20 points at 59.99 or 235.01. Keep deep shadows and
    # clipped highlights at zero, taper only over ten levels at either edge.
    outside = max(floor - mean, mean - 235, 0.0)
    return max(0.0, 20.0 - 2.0 * outside)


def evaluate(path, style=None, ignore_size=False, profile="auto"):
    im, full, visible, stored_style = load_work(path)
    style = style or (stored_style if stored_style in STYLES else "standard")
    W, H = im.size
    a = np.asarray(im).astype(np.float32)
    subj = subject_mask(im)
    n = max(1, int(subj.sum()))
    g = im.convert("L")
    L = np.asarray(g, dtype=np.float32)
    mn = a.min(axis=2)
    mx = a.max(axis=2)
    sat = mx - mn

    # 2026-12-02：逆光窗户/大亮背景是「贴着画面四边的亮区」，不算主体过曝。
    # subject_mask 只剔纯白(>=244)，230 左右的窗光会漏进来，把「高光无细节」算到主体头上。
    bright_bg = edge_connected(L >= 232)
    if float(bright_bg.sum()) / float(W * H) < 0.02:
        bright_bg = np.zeros_like(subj)
    keep = subj & ~bright_bg
    nk = max(1, int(keep.sum()))

    # ---- 定向缺陷指标 ----
    white_blow = float(((mn >= 250) & keep).sum()) / nk * 100.0
    edges = g.filter(ImageFilter.FIND_EDGES)
    grad = np.asarray(edges, dtype=np.float32)
    flat_hi = float(((L >= 240) & (grad < 6) & keep).sum()) / nk * 100.0
    ycc = im.convert("YCbCr")
    ycc_a = np.asarray(ycc).astype(np.float32)
    ycc_m = np.asarray(ycc.filter(ImageFilter.MedianFilter(3))).astype(np.float32)
    chroma_noise = float((np.abs(ycc_a[:, :, 1] - ycc_m[:, :, 1])[subj]).mean()
                         + (np.abs(ycc_a[:, :, 2] - ycc_m[:, :, 2])[subj]).mean())
    bh = max(1, int(H * 0.08)); bw = max(1, int(W * 0.08))
    band = np.zeros_like(subj)
    band[:bh, :] = True; band[-bh:, :] = True; band[:, :bw] = True; band[:, -bw:] = True
    edge_sat = float(sat[band].mean())
    mean_sat = float(sat[subj].mean())

    st = ImageStat.Stat(g)
    # 白底棚拍/立绘：整图均值被背景拉到 240+、方差被压到 33，会误判「过亮/没层次」。
    # 有明显白底（>=15%）时改用主体像素算曝光和层次，背景不参与打分；无白底仍用整图。
    bg_frac = 1.0 - (n / float(W * H))
    if bg_frac >= 0.15:
        _sv = L[subj]
        mean = float(_sv.mean())
        std = float(_sv.std())
    else:
        mean = st.mean[0]
        std = st.stddev[0]
    if min(W, H) > 2:
        edges = edges.crop((1, 1, W - 1, H - 1))
    edge = ImageStat.Stat(edges).mean[0]
    colors = len(im.resize((64, 64)).getcolors(64 * 64) or [])
    hist = np.asarray(g.histogram())
    total = float(W * H)
    dark = float(hist[:18].sum()) / total * 100.0
    bright = float(hist[238:].sum()) / total * 100.0
    sharpness = detail_ratio(g, L)
    matte = matte_pct(L)

    # ---- 扩展硬指标（2026-12-01 加）：锐度 / 细节能量 / 颗粒 / 色带 / 色偏 ----
    lap_arr = np.zeros_like(L)
    lap_arr[1:-1, 1:-1] = np.abs(4 * L[1:-1, 1:-1] - L[:-2, 1:-1] - L[2:, 1:-1]
                                  - L[1:-1, :-2] - L[1:-1, 2:])
    sharp_lap = float(lap_arr[subj].var()) if n > 0 else 0.0
    hf_arr = np.abs(L - np.asarray(g.filter(ImageFilter.GaussianBlur(1.2)), dtype=np.float32))
    hf_detail = float(hf_arr[subj].mean())
    # 2026-12-02：人像大光圈虚化时背景整片是糊的，全图平均必然低。
    # 取 8×8 分块的 90 分位数＝画面里真实存在的最锐细节（对焦点），写实线用这个判糊。
    sharp_peak, hf_peak = sharp_lap, hf_detail
    try:
        _h, _w = L.shape
        _bh, _bw = max(8, _h // 8), max(8, _w // 8)
        _sl, _hl = [], []
        for _y in range(0, max(1, _h - _bh + 1), _bh):
            for _x in range(0, max(1, _w - _bw + 1), _bw):
                _sl.append(float(lap_arr[_y:_y + _bh, _x:_x + _bw].var()))
                _hl.append(float(hf_arr[_y:_y + _bh, _x:_x + _bw].mean()))
        if _sl:
            _sl.sort(); _hl.sort()
            _k = min(len(_sl) - 1, int(len(_sl) * 0.9))
            sharp_peak = max(sharp_peak, _sl[_k])
            hf_peak = max(hf_peak, _hl[_k])
    except Exception:
        pass
    med = np.asarray(g.filter(ImageFilter.MedianFilter(3)), dtype=np.float32)
    flat_mask = (np.asarray(g.filter(ImageFilter.FIND_EDGES), dtype=np.float32) < 6) & subj
    luma_grain = float(np.abs(L - med)[flat_mask].mean()) if int(flat_mask.sum()) > 50 else 0.0
    hist_l = np.asarray(g.histogram()).astype(np.float64)
    # 2026-12-05 修「色阶断层」误判：原来在固定窗口 [24,232) 里数空直方图格子，
    # 但**暗调图根本不占用那段音域**——整张图压在 0~97 时，[98,232] 恒为空格，
    # 于是「图偏暗」被重复算成「色阶断层」，暗调样片 74.9 判死（实测 0.72）。
    # 改成按实际占用音域数：取 2%~98% 分位当窗口，只在画面真正用到的灰阶里找空档。
    # 正常曝光图窗口≈[20,235]，与旧口径几乎一致（0.149→0.000 只是把永远空的两端剔掉）；
    # 真正的断层图仍判得出（12 级量化 0.95、6 级 0.97）；窗口太窄（<24 级）时不判，避免误伤纯色图。
    if hist_l.sum() > 0:
        _cum = np.cumsum(hist_l) / hist_l.sum()
        _lo = int(np.searchsorted(_cum, 0.02))
        _hi = int(np.searchsorted(_cum, 0.98))
        _lo = max(0, min(_lo, 254))
        _hi = max(_lo + 1, min(_hi, 255))
        _window = hist_l[_lo:_hi + 1]
        band_ratio = float((_window == 0).mean()) if _window.size >= 24 else 0.0
    else:
        band_ratio = 0.0
    if n > 0:
        _mr = float(a[:, :, 0][subj].mean()); _mg = float(a[:, :, 1][subj].mean()); _mb = float(a[:, :, 2][subj].mean())
        color_cast = float(max(abs(_mr - _mg), abs(_mg - _mb), abs(_mr - _mb)))
    else:
        color_cast = 0.0
    rms_contrast = float(std / (mean + 1.0))

    score = 0.0
    diagnostics = []
    params = png_params(path)          # 生成参数（hq2/flow 写入，旧图没有）
    # 2026-12-02：写实（千问）和二次元（光辉）分开评分。
    # 写实照片本来就饱和度低、颗粒多、边缘更软，套二次元的阈值必然冤枉它。
    family = "real" if profile == "real" else "anime" if profile == "anime" else png_family(path)
    real = family == "real"
    if real:
        diagnostics.append({"code": "profile", "severity": "review",
                            "message": "按写实（千问）标准评分：饱和度/颗粒/锐度阈值已放宽",
                            "hint": ""})

    def flag(code, message, severe=False):
        diagnostics.append({"code": code, "severity": "high" if severe else "review",
                            "message": message, "hint": HINTS.get(code, "")})

    low_key = style == "low_key"
    soft = style == "soft"
    mono = style == "monochrome"
    # 2026-12-02 自动识别「暗调写真」：刻意压暗的图不该当欠曝重罚。
    # 三条同时成立才算：整体很暗 + 暗区占比大 + 主体本身还有亮度或边线可辨。
    # 整张糊黑的失败图主体也黑、边线也没了，仍然判死。
    subj_luma = 0.0
    try:
        if subj is not None and getattr(subj, "any", None) and subj.any():
            subj_luma = float(L[subj].mean())
    except Exception:
        subj_luma = 0.0
    auto_dark = (not (low_key or soft or mono)
                 and mean < 60 and dark >= 20
                 and (subj_luma >= 45 or (sharpness is not None and sharpness >= 0.20)))
    # 线条圈住的白纸和与外沿相连的白纸都是画面的一部分。
    paper_white = (mono and mean_sat < 8 and bright >= 35 and dark >= 1
                   and sharpness is not None and sharpness >= 0.48)
    if auto_dark:
        diagnostics.append({"code": "low_key", "severity": "review",
                            "message": "按暗调画面评分（自动识别：平均亮度 %.0f、暗区 %.0f%%）" % (mean, dark),
                            "hint": ""})
    exposure = 20 if paper_white else exposure_points(mean, 12 if auto_dark else 20 if low_key else 60)
    score += exposure
    if exposure < 20:
        flag("exposure", "整体偏暗或偏亮，平均亮度 %.0f" % mean)
        diagnostics[-1]["borderline"] = exposure > 0
        diagnostics[-1]["hint"] = "对照原要求检查脸与道具的暗部细节、亮部纹理和光源方向。"

    contrast_floor = 15 if auto_dark else 20 if low_key else 28 if soft else 40
    if std >= contrast_floor:
        score += 20
    else:
        score += std * 16 / contrast_floor
        flag("contrast", "明暗层次偏少，亮度标准差 %.0f" % std)

    # 2026-12-05：soft（显式声明的柔焦档）和 low_key / auto_dark（压暗档）不能用普通档的
    # 边缘能量门槛。FIND_EDGES 均值同时随虚焦和亮度一起掉，普通档 8 分门槛套上去是双重惩罚：
    # 模糊已经由下面 blur / empty 两关的硬地板判过一遍（soft 硬地板 0.08、暗调 0.06），
    # 这里再按普通档扣一次，就把「刻意柔焦 / 刻意压暗」的合格样片压到 80.0 / 74.9 判死。
    # 实测：柔焦 2.65px 样片 80.0→94.6、暗调 0.38 样片 74.9→90.0 过线；
    # 而糊到 5px 的样片仍被 blur 硬缺陷封顶 69，全黑图仍走 empty 判死，85 总门槛不动。
    edge_floor = 1.5 if auto_dark or low_key else 1.0 if soft else 6 if real else 8
    if edge >= edge_floor:
        score += 20
    else:
        score += edge * 17.6 / edge_floor

    if mono or colors >= 800:
        score += 15
    else:
        score += colors / 800.0 * 15

    dark_limit = 70 if auto_dark else 55 if low_key else 25 if real else 15
    excess = max(0.0, dark - dark_limit) + max(0.0, bright - 92.0)
    if not excess:
        score += 15
    else:
        score += max(0, 15 - excess * 0.5)
        if excess > 3:
            flag("exposure", "极暗区域 %.0f%%，极亮区域 %.0f%%" % (dark, bright))

    # 2026-12-03 主人定：自检不再卡分辨率——只追质感和细节。
    # 尺寸既不划线也不扣分，满 10 分照给；只有明显偏小时留一句 review 提示（不拦图），
    # 免得「hires 没开 / size 写小了」这类参数事故完全没痕迹。--ignore-size 保留成兼容行为。
    score += 10
    small_edge = 1024 if real else 1500
    if max(full) < small_edge:
        flag("size", "尺寸 %dx%d 低于以往门槛 %d：现在不扣分也不拦图，只提示一句（评分只看质感与细节）"
             % (full[0], full[1], small_edge))

    # ---- v2 缺陷扣分 ----
    white_limit = 11.0 if real else 8.0
    if not paper_white and white_blow > white_limit:
        pen = min(30.0, (white_blow - white_limit) * 2.0)
        score -= pen
        flag("exposure", "除去相连白底后的死白面积 %.1f%%" % white_blow)

    flat_limit = 22.0 if real else 14.0
    if not paper_white and flat_hi > flat_limit:
        pen = min(30.0, (flat_hi - flat_limit) * 2.2)
        score -= pen
        flag("exposure", "高光细节不足，占分析区域 %.1f%%" % flat_hi)

    chroma_limit = 5.5 if real else 3.0
    if chroma_noise > chroma_limit:
        pen = min(40.0, (chroma_noise - chroma_limit) * 4.5)
        score -= pen
        severe_noise = chroma_noise >= 6.0 and sharpness is not None and sharpness >= 0.9
        flag("noise", "色度噪声 %.2f，细小彩色残差偏多" % chroma_noise, severe_noise)

    if edge_sat > 90.0 and edge_sat - mean_sat > 25:
        pen = min(30.0, (edge_sat - 90.0) * 3.0)
        score -= pen
        flag("palette", "边缘带饱和度 %.1f，高于画面主要区域" % edge_sat)

    sat_floor = 12.0 if (auto_dark or real) else 8.0 if low_key else 25.0
    if not mono and mean_sat < sat_floor:
        score -= min(25.0, (sat_floor - mean_sat) * 1.2)
        flag("palette", "饱和度 %.1f，检查是否符合所需配色" % mean_sat)
        diagnostics[-1]["issue"] = "low_saturation"
    elif not mono and colors < 800:
        flag("palette", "缩略图颜色数 %d，核对是否为预期的少色画风" % colors)

    # ---- 扩展硬指标扣分 ----
    # ---- 参数关（2026-12-01 加）：锯齿测不出来，但生成参数能确定地判 ----
    hires_desc = params.get("dsh_hires")
    # 只卡 hq2（定稿链路）；flow 是积木链路，hires 本就按需开，不套这条线
    if hires_desc and hires_desc != "none" and params.get("dsh_engine") == "hq2":
        _parts = str(hires_desc).split(":")
        try:
            _hscale = float(_parts[0])
            _hsteps = int(_parts[2])
        except Exception:
            _hscale, _hsteps = 0.0, 0
        if _hscale < 1.68 or _hsteps < 26:
            score -= 15
            flag("hires", "二次采样缩水（scale %s / steps %s）——锯齿的直接来源" % (_hscale, _hsteps), True)

    sharp_floor = 12.0 if auto_dark else 20.0 if real else 30.0
    sharp_use = sharp_peak if real else sharp_lap
    if not soft and sharp_use < sharp_floor:
        score -= min(18.0, (sharp_floor - sharp_use) * 0.6)
        flag("sharp", "拉普拉斯清晰度 %.0f，主体偏软或偏糊" % sharp_use)
    hf_floor = 0.16 if auto_dark else 0.26 if real else 0.40
    hf_use = hf_peak if real else hf_detail
    if not soft and hf_use < hf_floor:
        score -= min(15.0, (hf_floor - hf_use) * 30.0)
        flag("detail", "细节能量 %.2f，画面偏平" % hf_use)
    grain_limit = 14.0 if real else 8.0
    if luma_grain > grain_limit:
        score -= min(12.0, (luma_grain - grain_limit) * 2.0)
        flag("noise", "平坦区颗粒 %.1f，噪点偏多" % luma_grain)
    band_limit = 0.55 if real else 0.45
    if band_ratio > band_limit:
        score -= min(10.0, (band_ratio - band_limit) * 40.0)
        flag("banding", "色阶断层，中间调空档比例 %.2f" % band_ratio)
    # 2026-12-03：红灯笼/暖光/夜景照片天然偏色（实测 69~74），不是缺陷；
    # 写实线容差放到 85，真正被滤镜压坏的图跑到 103 仍然判。单纯数颜色数分不开这两类，别用。
    cast_limit = 85.0 if real else 55.0
    if color_cast > cast_limit:
        score -= min(10.0, (color_cast - cast_limit) * 0.5)
        flag("cast", "色偏过大，通道均值差 %.0f（极端单色才报）" % color_cast)

    blur_review = 0.14 if auto_dark else 0.26 if real else 0.18 if soft else 0.36
    if visible < 0.5:
        flag("empty", "有效像素太少，画面几乎全透明", True)
    elif std < 2 or (sharpness is None and edge < 1.25):
        flag("empty", "可辨的明暗或线条太少，画面接近空白", True)
    elif sharpness is not None and sharpness < blur_review:
        hard_floor = 0.06 if auto_dark else 0.12 if real else 0.08 if soft else 0.18
        score -= min(22.0, (blur_review - sharpness) * 60)
        flag("blur", "结构区域的细边比例 %.2f，主体可能发糊" % sharpness, sharpness < hard_floor)

    if matte >= 6:
        score -= min(25.0, matte)
        flag("matte", "检测到成对贴边的黑白硬边，面积约 %.1f%%" % matte, matte >= 10)

    if any(item["severity"] == "high" for item in diagnostics):
        score = min(score, 69.0)

    score = round(min(100, max(0, score)), 1)
    side_colors, curtain_colors = edge_samples(im) if style != "monochrome" and visible >= 99 else (None, None)
    return {
        "file": os.path.basename(path),
        "size": [full[0], full[1]],
        "score": score,
        "verdict": "PASS" if score >= PASS_SCORE else "RETRY",
        "style": style,
        "mean": round(mean, 1),
        "std": round(std, 1),
        "edge": round(edge, 1),
        "colors": colors,
        "darkPct": round(dark, 1),
        "brightPct": round(bright, 1),
        "whiteBlow": round(white_blow, 2),
        "flatHi": round(flat_hi, 2),
        "chromaNoise": round(chroma_noise, 2),
        "edgeSat": round(edge_sat, 1),
        "meanSat": round(mean_sat, 1),
        "detailRatio": round(sharpness, 3) if sharpness is not None else None,
        "mattePct": round(matte, 1),
        "sharpLap": round(sharp_lap, 1),
        "hfDetail": round(hf_detail, 2),
        "lumaGrain": round(luma_grain, 2),
        "bandRatio": round(band_ratio, 3),
        "colorCast": round(color_cast, 1),
        "rmsContrast": round(rms_contrast, 2),
        "params": params or None,
        "visiblePct": round(visible, 1),
        "reviewCells": review_cells(L, grad),
        "sideHues": side_colors,
        "curtainHues": curtain_colors,
        "portraitTop": portrait_top_edge(im),
        "diagnostics": diagnostics,
        "issues": [item["message"] for item in diagnostics],
    }


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="检查图片的技术质量")
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--style", choices=STYLES, help="覆盖图片保存的自检风格")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--ignore-size", action="store_true", help="只比画质：尺寸不计分、不判硬缺陷")
    ap.add_argument("--profile", choices=("auto", "real", "anime"), default="auto",
                    help="评分标准：auto 按 PNG 底座自动认（qwen=写实，illustrious=二次元）")
    args = ap.parse_args()
    results = []
    for p in args.paths:
        if not os.path.exists(p):
            results.append({"file": p, "error": "not found"})
            continue
        try:
            results.append(evaluate(p, args.style, args.ignore_size, args.profile))
        except Exception as e:
            results.append({"file": p, "error": str(e)})
    if args.json:
        print(json.dumps(results, ensure_ascii=False))
    else:
        for r in results:
            if "error" in r:
                print("[ERR] %s: %s" % (r["file"], r["error"]))
                continue
            print("%s  %s  %.1f/100  %dx%d" % (r["verdict"], r["file"], r["score"], r["size"][0], r["size"][1]))
            for note in r["issues"]:
                print("      - " + note)
            for hint in dict.fromkeys(item["hint"] for item in r["diagnostics"]):
                print("        " + hint)
    return 0 if all(r.get("verdict") == "PASS" for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
