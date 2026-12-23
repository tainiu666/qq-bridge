#!/usr/bin/env python
"""保真自检：量化 img2img / 重绘之后，成图相对源图到底改了多少结构。

为什么要有它：fish_check 只量亮度、饱和度、噪点，测不出「脸被重画了 / 饰品没了 /
衣服配色改了 / 姿势漂了」。光辉底模做 img2img 时这类细节改动它一分不扣，
所以单独补这一关。

用法:
  python tools/fidelity_check.py --src 源图 --gen 成图 [--min-ssim 0.88] [--json]
  python tools/fidelity_check.py --src a.png --gen b.png --denoise 0.55
  python tools/fidelity_check.py --src refs/pick/combo_x.png --gen 成图 --src-panel auto

判定:
  KEEP  ssim >= 0.88        结构基本保住，适合「只改表情/光线/质感」
  WARN  0.72 <= ssim < 0.88 结构已有可见改动，核对改动是否在预期内
  FAIL  ssim < 0.72         基本等于重画，原图细节别指望还在
退出码: KEEP/WARN 为 0；给了 --min-ssim 且低于它时为 1；源图/成图读不出来为 2（无法评分）。

【2026-12-05·双参考拼版】refs.py compose 出来的「左角色 + 右服装/姿势」合成图，
是**喂采样**用的多面板输入，不是角色本体。整张拼版去算 SSIM 等于拿
「角色 + 另一张衣服图 + 中缝」跟单张成图比，必然虚低，于是合法的换装/换姿势被全图误杀。
所以默认 --src-panel auto：认出是 compose 合成图就只裁左栏（角色本人）来比，
同时把整图 SSIM 单独报成 whole_ssim 供参考。

【重要】全图/整栏 SSIM **不等于锁脸**。它只说明「整体灰度结构像不像」：
换衣服、换姿势、改质感都会让分数掉下来，而脸被换成另一个人只要构图相近反而可能高分。
分数只用来发现「重绘幅度明显超出声明」，脸像不像、饰品在不在必须人眼看。

【2026-12-20·抗画幅辅助指标】新增与尺度/画幅无关的 histogram_similarity（HSV 直方图交集）、
phash_similarity（感知哈希）、edge_structure（同尺寸边缘结构 F1），全部用 numpy/PIL 实现（cv2
可用但不强制）。源图与成图宽高比差异 > 2% 时：JSON 增加 aspect_warning / aspect_note，文本打印
「比例不同，SSIM 参考性下降，看辅助指标」。原有 verdict 阈值与退出码语义保持不变。
"""
import argparse
import ctypes
from functools import lru_cache
import json
import os
from pathlib import Path
import sys

import numpy as np
from PIL import Image

# 布局解析只有一份：与 compose / comfy_flow 的裁栏共用 refs.reference_panels。
# 默认只认 compose 写进去的布局元数据；灰缝猜测只在调用方显式声明 --paired-reference 时开。
from refs import reference_panels


def load(path):
    im = Image.open(path).convert('RGB')
    return im


def gray_arr(im, size):
    """转灰度 float 数组，统一到 size=(w,h)。"""
    g = im.convert('L').resize(size, Image.LANCZOS)
    return np.asarray(g, dtype=np.float64)


def box(a, w):
    """w x w 均匀窗口均值（累积和实现，reflect 边界）。"""
    p = w // 2
    ap = np.pad(a, p, mode='reflect')
    cs = np.cumsum(np.cumsum(ap, axis=0), axis=1)
    cs = np.pad(cs, ((1, 0), (1, 0)), mode='constant')
    return (cs[w:, w:] - cs[:-w, w:] - cs[w:, :-w] + cs[:-w, :-w]) / (w * w)


NATIVE_DIR = Path(__file__).resolve().parents[1] / 'native' / 'fidelity'
SSIM_LIB = NATIVE_DIR / 'target' / ('ssim' + ('.dll' if os.name == 'nt' else
                                              '.dylib' if sys.platform == 'darwin' else '.so'))


@lru_cache(maxsize=1)
def load_ssim(lib=SSIM_LIB):
    try:
        fn = ctypes.CDLL(str(lib)).qq_ssim7_v1
    except (OSError, AttributeError):
        return None
    array = np.ctypeslib.ndpointer(dtype=np.float64, ndim=2, flags=('C_CONTIGUOUS', 'ALIGNED'))
    fn.argtypes = [array, array, array, ctypes.c_size_t, ctypes.c_size_t]
    fn.restype = ctypes.c_int
    return fn


def ssim_map(a, b, w=7):
    # gray_arr supplies contiguous float64 arrays with integer luminance.
    if (w == 7 and 65536 <= a.size <= 32 * 1024**2 and a.shape == b.shape
            and a.ndim == 2 and min(a.shape) >= 4 and max(a.shape) <= 32768
            and all(x.dtype == np.float64 and x.flags.c_contiguous and x.flags.aligned
                    for x in (a, b)) and os.getenv('QQB_NATIVE_SSIM') != '0'):
        fn = load_ssim()
        if fn is not None:
            out = np.empty_like(a)
            if fn(a, b, out, *a.shape) == 0:
                return out
    return numpy_ssim_map(a, b, w)


def numpy_ssim_map(a, b, w=7):
    C1, C2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    mu_a, mu_b = box(a, w), box(b, w)
    saa = box(a * a, w) - mu_a ** 2
    sbb = box(b * b, w) - mu_b ** 2
    sab = box(a * b, w) - mu_a * mu_b
    num = (2 * mu_a * mu_b + C1) * (2 * sab + C2)
    den = (mu_a ** 2 + mu_b ** 2 + C1) * (saa + sbb + C2) + 1e-12
    return num / den


def edge_map(g, q=0.90):
    gy, gx = np.gradient(g)
    mag = np.hypot(gx, gy)
    thr = np.quantile(mag, q)
    return mag >= thr


def edge_f1(ea, eb):
    tp = float(np.logical_and(ea, eb).sum())
    if tp == 0:
        return 0.0
    prec = tp / float(ea.sum() + 1e-9)
    rec = tp / float(eb.sum() + 1e-9)
    return 2 * prec * rec / (prec + rec + 1e-9)


@lru_cache(maxsize=1)
def load_rgb(lib=SSIM_LIB):
    try:
        fn = ctypes.CDLL(str(lib)).qq_rgb_stats_v1
    except (OSError, AttributeError):
        return None
    fn.argtypes = [np.ctypeslib.ndpointer(dtype=np.uint8, ndim=3, flags="C_CONTIGUOUS"),
                   ctypes.c_size_t, np.ctypeslib.ndpointer(dtype=np.float64, shape=(4,))]
    fn.restype = ctypes.c_int
    return fn


def color_stats(im, size):
    scaled = im.resize(size, Image.LANCZOS)
    pixels = scaled.width * scaled.height
    if (scaled.mode == 'RGB' and 65536 <= pixels <= 32 * 1024**2
            and os.getenv('QQB_NATIVE_SSIM') != '0'):
        fn = load_rgb()
        if fn is not None:
            rgb = np.asarray(scaled)
            out = np.empty(4, dtype=np.float64)
            if fn(rgb, pixels, out) == 0:
                return {'mean': out[:3], 'sat': float(out[3])}
    a = np.asarray(scaled, dtype=np.float64)
    sat = a.max(axis=2) - a.min(axis=2)
    return {'mean': a.mean(axis=(0, 1)), 'sat': float(sat.mean())}


def _resample():
    return getattr(Image, 'Resampling', Image).LANCZOS


def _dct_matrix(n):
    k = np.arange(n)[:, None]
    m = np.arange(n)[None, :]
    D = np.cos(np.pi * (2 * m + 1) * k / (2 * n)) * np.sqrt(2.0 / n)
    D[0, :] /= np.sqrt(2.0)
    return D


def phash_bits(im, hash_size=8, img_size=32):
    """感知哈希（DCT-II 低频符号），返回 64 位布尔数组。"""
    g = np.asarray(im.convert('L').resize((img_size, img_size), _resample()), dtype=np.float64)
    D = _dct_matrix(img_size)
    dct = D @ g @ D.T
    low = dct[:hash_size, :hash_size].ravel()[1:]
    return low > np.median(low)


def phash_similarity(im_a, im_b):
    """pHash 位一致率（0..1），把随机图约 0.5 的基线压到 0。"""
    a, b = phash_bits(im_a), phash_bits(im_b)
    raw = float(np.mean(a == b))
    return float(np.clip((raw - 0.5) / 0.5, 0.0, 1.0))


def histogram_similarity(im_a, im_b):
    """HSV 三通道直方图交集（0..1），先各自缩到固定尺寸，与画幅比例无关。"""
    def hist(im):
        arr = np.asarray(im.convert('RGB').resize((96, 96), _resample()).convert('HSV'),
                         dtype=np.int32)
        h, _ = np.histogramdd(arr.reshape(-1, 3), bins=(12, 4, 4),
                              range=((0, 256), (0, 256), (0, 256)))
        s = h.sum()
        return h / s if s else h
    return float(np.clip(np.minimum(hist(im_a), hist(im_b)).sum(), 0.0, 1.0))


def edge_structure(im_a, im_b, size=(128, 128)):
    """边缘结构 F1：各自缩到同尺寸后看梯度边缘是否落在同一位置。"""
    def edges(im):
        g = np.asarray(im.convert('L').resize(size, _resample()), dtype=np.float64)
        gy, gx = np.gradient(g)
        mag = np.hypot(gx, gy)
        if mag.max() < 1e-9:
            return np.zeros_like(mag, dtype=bool)
        return (mag >= np.quantile(mag, 0.90)) & (mag > 1e-9)
    ea, eb = edges(im_a), edges(im_b)
    sa, sb = float(ea.sum()), float(eb.sum())
    if sa == 0 and sb == 0:
        return 1.0
    if sa == 0 or sb == 0:
        return 0.0
    tp = float(np.logical_and(ea, eb).sum())
    if tp == 0:
        return 0.0
    prec, rec = tp / sa, tp / sb
    return float(np.clip(2 * prec * rec / (prec + rec + 1e-12), 0.0, 1.0))


def verdict_of(s):
    if s >= 0.88:
        return 'KEEP'
    if s >= 0.72:
        return 'WARN'
    return 'FAIL'


def advice(v, s, denoise, panel, restyle, edit_mode=None):
    if edit_mode or restyle:
        mode = edit_mode or "restyle"
        scope = "原图" if panel == "whole" else ("拼版左栏" if panel == "left" else "拼版右栏")
        review = {
            "outfit": "换装会改变服装区域。核对旧衣残留、新衣细节、脸、手持物和背景。",
            "pose": "换姿势会改变轮廓。核对身份、服饰、关节和遮挡。",
            "restyle": "改图可能改变质感。核对改动边界、主体和保留项。",
        }[mode]
        return f"与{scope}的灰度结构相似度为 {s:.3f}，不能据此判断身份。{review}仅显式保真门槛参与拦截。"
    head = {
        'KEEP': '结构保住了：表情/光线/质感改得动，脸和配饰基本没被重画。',
        'WARN': '改动可见但不是重画，逐块核对脸、饰品、衣服配色是否还在预期内。',
        'FAIL': ('接近重画（ssim %.3f）：别指望原图的脸、饰品、衣服配色还在。'
                 '只想微调就把 denoise 降到 0.5 以下，或改用 inpaint 只重画目标区域。' % s),
    }[v]
    if v == 'WARN' and denoise is not None and denoise >= 0.7:
        head += ' denoise %.2f 本来就该有这种幅度，重点看有没有改坏而不是有没有改。' % denoise
    if panel != 'whole':
        head += ' 比的是合成图%s栏（角色本体），不是整张拼版。' % ('左' if panel == 'left' else '右')
    head += ' 另外：SSIM 不等于锁脸——换衣服、换姿势会自然掉分，脸被换人却可能高分，人眼必须过一遍。'
    return head


def main():
    # Windows 控制台默认 GBK，中文提示会乱码；强行按 UTF-8 输出
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except Exception:
            pass
    ap = argparse.ArgumentParser(description='img2img / 重绘的保真自检')
    ap.add_argument('--src', required=True, help='源图（img2img 的输入）')
    ap.add_argument('--gen', required=True, help='成图')
    ap.add_argument('--denoise', type=float, help='本次重绘用的 denoise，写进建议里方便归因')
    ap.add_argument('--min-ssim', type=float, default=None, help='低于这个值退出码为 1，供脚本拦截')
    ap.add_argument('--src-panel', choices=('auto', 'left', 'right', 'whole'), default='auto',
                    help='源图是 refs.py compose 的左右合成图时，只比哪一栏：'
                         'auto=有布局元数据就取左栏（角色本体）、left 左栏、right 右栏、whole 整张（默认按整张）')
    ap.add_argument('--paired-reference', action='store_true',
                    help='显式声明源图就是 refs.py compose 的合成图：允许在缺布局元数据时按居中灰缝认左右栏'
                         '（旧版 compose 图）。**普通图别加**，照片里的竖灰线会被当成中缝。')
    ap.add_argument('--restyle', action='store_true',
                    help='本次是 restyle/改画风：只解释分数，不暗示结构被破坏')
    ap.add_argument('--edit-mode', choices=('outfit', 'pose', 'restyle'), help='按千问编辑目标解释保真分数')
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()

    try:
        si, gi = load(a.src), load(a.gen)
    except Exception as e:
        print('读取图片失败：%s' % e, file=sys.stderr)
        return 2

    panels = reference_panels(a.src, legacy_seam=bool(a.paired_reference))
    panel = a.src_panel
    if panel == 'auto':
        panel = 'left' if panels else 'whole'
    if panel in ('left', 'right'):
        if not panels:
            print('源图没有 compose 的左右布局元数据，取不到%s栏；'
                  '要按整图比对请传 --src-panel whole，或直接传角色原图当 --src。'
                  '（旧版 compose 图没有元数据，确实要按灰缝认的话显式加 --paired-reference）'
                  % ('左' if panel == 'left' else '右'), file=sys.stderr)
            return 2
        base = si.crop(panels[0] if panel == 'left' else panels[1])
    else:
        base = si

    # 统一到要比的那一栏尺寸（成图可能是超分后的）
    size = base.size
    ga, gb = gray_arr(base, size), gray_arr(gi, size)
    smap = ssim_map(ga, gb)
    s = float(smap.mean())
    # 整图 SSIM 只作为参考值报出来（拼版时它没有判定意义，别拿它当结论）。
    # whole 时 base 就是整图，s 已是整图 SSIM，直接复用，避免再算一遍。
    whole = s if panel == 'whole' else float(
        ssim_map(gray_arr(si, si.size), gray_arr(gi, si.size)).mean())

    # 分块：找出改动最集中的区域
    h, w = smap.shape
    blocks = []
    for ry in range(3):
        for rx in range(3):
            sub = smap[int(h * ry / 3):int(h * (ry + 1) / 3), int(w * rx / 3):int(w * (rx + 1) / 3)]
            blocks.append({'cell': '%d%d' % (rx, ry), 'ssim': round(float(sub.mean()), 4)})
    blocks.sort(key=lambda b: b['ssim'])
    worst = blocks[0]

    f1 = edge_f1(edge_map(ga), edge_map(gb))
    # 抗画幅/尺度辅助指标：先各自缩到固定尺寸，避免构图比例差异把分数拉低
    hist_sim = histogram_similarity(base, gi)
    phash_sim = phash_similarity(base, gi)
    edge_sim = edge_structure(base, gi)
    ar_src = base.width / float(max(1, base.height))
    ar_gen = gi.width / float(max(1, gi.height))
    aspect_pct = abs(ar_src - ar_gen) / max(ar_src, 1e-9) * 100.0
    aspect_warn = aspect_pct > 2.0
    aspect_note = None
    if aspect_warn:
        aspect_note = ('比例不同，SSIM 参考性下降，看辅助指标'
                       '（源图比例 %.4f，成图比例 %.4f，差异 %.1f%%；'
                       'histogram_similarity=%.4f phash_similarity=%.4f edge_structure=%.4f）'
                       % (ar_src, ar_gen, aspect_pct, hist_sim, phash_sim, edge_sim))
    ca, cb = color_stats(base, size), color_stats(gi, size)
    dmean = [round(float(x), 2) for x in (cb['mean'] - ca['mean'])]
    dsat = round(cb['sat'] - ca['sat'], 2)

    v = verdict_of(s)
    report = {
        'src': a.src, 'gen': a.gen, 'denoise': a.denoise,
        'ssim': round(s, 4), 'whole_ssim': round(whole, 4), 'panel': panel,
        'scored': True,
        'edge_f1': round(f1, 4),
        'histogram_similarity': round(hist_sim, 4),
        'phash_similarity': round(phash_sim, 4),
        'edge_structure': round(edge_sim, 4),
        'aspect_ratio_src': round(ar_src, 4),
        'aspect_ratio_gen': round(ar_gen, 4),
        'aspect_diff_pct': round(aspect_pct, 2),
        'aspect_warning': bool(aspect_warn),
        'worst_cell': worst['cell'], 'worst_ssim': worst['ssim'],
        'blocks': blocks,
        'rgb_shift': dmean, 'sat_shift': dsat,
        'verdict': v,
        'advice': advice(v, s, a.denoise, panel, a.restyle, a.edit_mode),
    }
    if aspect_note:
        report['aspect_note'] = aspect_note
    if panel != 'whole':
        report['panel_note'] = ('源图是左右合成图，已只比%s栏（角色本体）；'
                                '整图 SSIM %.4f 仅供参考，判定用的是这一栏。'
                                % ('左' if panel == 'left' else '右', whole))

    if a.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        print('SSIM=%.4f EDGE_F1=%.4f VERDICT=%s PANEL=%s' % (s, f1, v, panel))
        if panel != 'whole':
            print('（整图 SSIM=%.4f 仅参考：合成图的整图分数没有判定意义）' % whole)
        print('改动最大块 = %s（ssim %.3f）' % (worst['cell'], worst['ssim']))
        print('色偏 RGB%s 饱和度%+.1f' % (dmean, dsat))
        print('抗画幅辅助：HIST_SIM=%.4f PHASH_SIM=%.4f EDGE_STRUCT=%.4f'
              % (hist_sim, phash_sim, edge_sim))
        if aspect_note:
            print('比例不同，SSIM 参考性下降，看辅助指标（源图比例 %.4f，成图比例 %.4f，差异 %.1f%%）'
                  % (ar_src, ar_gen, aspect_pct))
        print('建议：' + report['advice'])

    if a.min_ssim is not None and s < a.min_ssim:
        print('保真不达标：%.4f < %.2f' % (s, a.min_ssim), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
