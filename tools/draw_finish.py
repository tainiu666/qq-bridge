#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""保守精修库：只改善技术质量（边缘感知明暗层次、暗部色阶、发丝/衣料细节）。

finish(path, style='standard', strength=0.45) -> {path, accepted, reason, metrics}
CPU PIL/numpy；不改变尺寸/几何；独立输出 <stem>-finish.png；异常与保守拒绝时回退为原像素 PNG。
不处理人物身份、构图或内容语义，也不修改源文件。
"""
import json
import math
import os
import tempfile
import time

import numpy as np
from PIL import Image, ImageFilter, PngImagePlugin

VERSION = '1.0'
STYLES = {
    'standard': {'fine': 0.80, 'mid': 0.50, 'shadow': 0.060, 'skin': 0.35},
    'soft': {'fine': 0.50, 'mid': 0.30, 'shadow': 0.035, 'skin': 0.25},
    'low_key': {'fine': 0.70, 'mid': 0.55, 'shadow': 0.085, 'skin': 0.30},
}
ALIASES = {'auto': 'standard', 'lowkey': 'low_key'}
LIMITS = {'luma_p99': 9.0, 'luma_max': 15.0, 'chroma_p99': 1.2, 'chroma_max': 3.0,
          'flat_p99': 1.5, 'skin_mean': 4.5, 'noise_gain': 1.12, 'halo_max': 1.5}


def _smooth(lo, hi, x):
    t = np.clip((x - lo) / (hi - lo + 1e-12), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _box(a, r):
    r = max(1, int(r))
    h, w = a.shape
    p = np.pad(a.astype(np.float32, copy=False), r, mode='edge')
    s = np.zeros((h + 2 * r + 1, w + 2 * r + 1), dtype=np.float64)
    s[1:, 1:] = p.cumsum(0, dtype=np.float64).cumsum(1, dtype=np.float64)
    k = 2 * r + 1
    total = s[k:, k:] - s[:-k, k:] - s[k:, :-k] + s[:-k, :-k]
    return (total / (k * k)).astype(np.float32)


def _guided(i, i2, r, eps):
    m = _box(i, r)
    v = np.maximum(_box(i2, r) - m * m, 0.0)
    a = v / (v + eps)
    b = m - a * m
    return _box(a, r) * i + _box(b, r), m, v


def _blur(mask, radius):
    u8 = np.clip(mask * 255.0 + 0.5, 0, 255).astype(np.uint8)
    filtered = Image.fromarray(u8, 'L').filter(ImageFilter.GaussianBlur(radius))
    return np.asarray(filtered, dtype=np.float32) / 255.0


def _metadata(src):
    text = {}
    try:
        for k, v in (src.text or {}).items():
            if str(k) != 'dsh_finish':
                text[str(k)] = v if isinstance(v, str) else str(v)
    except Exception:
        pass
    return {'text': text, 'icc_profile': src.info.get('icc_profile'),
            'exif': src.info.get('exif'), 'dpi': src.info.get('dpi')}


def _has_alpha(src):
    return 'A' in src.getbands() or 'transparency' in src.info


def _out_path(source):
    stem, _ = os.path.splitext(os.path.abspath(source))
    return stem + '-finish.png'


def _save_png(path, image, meta, marker):
    folder = os.path.dirname(path) or '.'
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.finish-', suffix='.png', dir=folder)
    os.close(fd)
    try:
        info = PngImagePlugin.PngInfo()
        for k, v in (meta.get('text') or {}).items():
            try:
                info.add_text(str(k), str(v))
            except Exception:
                pass
        info.add_text('dsh_finish', json.dumps(marker, ensure_ascii=True, sort_keys=True, separators=(',', ':')))
        kwargs = {'format': 'PNG', 'pnginfo': info, 'compress_level': 6}
        if meta.get('icc_profile'):
            kwargs['icc_profile'] = meta['icc_profile']
        if meta.get('exif'):
            kwargs['exif'] = meta['exif']
        if meta.get('dpi'):
            kwargs['dpi'] = meta['dpi']
        image.save(tmp, **kwargs)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _fallback(source, out, reason, style, strength, metrics, started, detail=None):
    metrics = dict(metrics or {})
    try:
        with Image.open(source) as src:
            meta = _metadata(src)
            src.load()
            image = src.copy()
        marker = {'version': VERSION, 'accepted': False, 'reason': reason,
                  'style': style, 'strength': strength, 'chain': 'cpu-pil-numpy'}
        if detail:
            marker['detail'] = str(detail)[:200]
        _save_png(out, image, meta, marker)
        metrics['elapsed_ms'] = round((time.perf_counter() - started) * 1000.0, 1)
        return {'path': out, 'accepted': False, 'reason': reason, 'metrics': metrics}
    except Exception as exc:
        metrics['fallback_error'] = str(exc)[:200]
        metrics['elapsed_ms'] = round((time.perf_counter() - started) * 1000.0, 1)
        return {'path': source, 'accepted': False, 'reason': reason, 'metrics': metrics}


def _enhance(rgb, alpha, style, strength):
    h, w = rgb.shape[:2]
    y = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
    y = y.astype(np.float32)
    y2 = y * y
    side = min(h, w)
    r_fine = max(1, int(round(side / 384.0)))
    r_mid = max(3, int(round(side / 96.0)))
    base_f, _, _ = _guided(y, y2, r_fine, 0.0009)
    base_m, mean_m, var_m = _guided(y, y2, r_mid, 0.0035)
    flat = 1.0 - _smooth(0.00012, 0.0012, var_m)
    flat_ratio = float((var_m < 0.00012).mean())
    d_fine = y - base_f
    d_mid = base_f - base_m
    sel = var_m < 0.0002
    if int(sel.sum()) >= 64:
        noise = float(np.median(np.abs(d_fine[sel])) * 1.4826)
    else:
        noise = float(np.median(np.abs(d_fine)) * 0.7)
    noise = float(np.clip(noise, 0.0008, 0.02))
    af = np.abs(d_fine)
    d_fine *= np.maximum(af - noise, 0.0) / np.maximum(af, 1e-6)
    am = np.abs(d_mid)
    d_mid *= np.maximum(am - 1.5 * noise, 0.0) / np.maximum(am, 1e-6)
    gy = np.zeros_like(base_m)
    gx = np.zeros_like(base_m)
    gy[1:-1, :] = (base_m[2:, :] - base_m[:-2, :]) * 0.5
    gx[:, 1:-1] = (base_m[:, 2:] - base_m[:, :-2]) * 0.5
    edge = _smooth(0.015, 0.085, np.sqrt(gx * gx + gy * gy))
    r8, g8, b8 = rgb[..., 0] * 255.0, rgb[..., 1] * 255.0, rgb[..., 2] * 255.0
    cb = 128.0 - 0.168736 * r8 - 0.331264 * g8 + 0.5 * b8
    cr = 128.0 + 0.5 * r8 - 0.418688 * g8 - 0.081312 * b8
    skin = ((r8 > 60) & (r8 > g8 * 1.02) & (g8 > b8 * 0.92) &
            (cb >= 77) & (cb <= 134) & (cr >= 133) & (cr <= 178)).astype(np.float32)
    skin = _blur(skin, max(1, int(round(side / 220.0))))
    dark = _smooth(0.012, 0.08, base_m) * (1.0 - _smooth(0.42, 0.72, base_m))
    lift = dark * (0.65 + 0.35 * (1.0 - base_m))
    hl = 1.0 - 0.75 * _smooth(0.80, 0.985, base_m)
    p = STYLES[style]
    protect = 1.0 - (1.0 - p['skin']) * skin
    edge_guard = 1.0 - 0.65 * edge
    active = (1.0 - flat) * alpha * hl
    delta = strength * active * protect * (
        p['fine'] * d_fine * edge_guard + p['mid'] * d_mid * edge_guard + p['shadow'] * lift)
    maxd = 0.018 + 0.032 * strength
    delta = np.clip(delta, -maxd, maxd)
    y8 = np.clip(y * 255.0 + 0.5, 0, 255).astype(np.uint8)
    lo = np.asarray(Image.fromarray(y8, 'L').filter(ImageFilter.MinFilter(5)), dtype=np.float32) / 255.0
    hi = np.asarray(Image.fromarray(y8, 'L').filter(ImageFilter.MaxFilter(5)), dtype=np.float32) / 255.0
    pad = 1.0 / 255.0
    y_new = np.clip(y + delta, np.minimum(y, lo - pad), np.maximum(y, hi + pad))
    delta = y_new - y
    out = np.clip(rgb + delta[..., None], 0.0, 1.0)
    changed = np.abs(out - rgb).max(axis=2) > (0.5 / 255.0)
    hp_before = y - _box(y, r_fine)
    hp_after = y_new - _box(y_new, r_fine)
    detail_gain = (np.abs(hp_after).mean() - np.abs(hp_before).mean()) * 255.0
    fmask = flat > 0.8
    noise_gain = 1.0
    if int(fmask.sum()) >= 64:
        n0 = float(np.sqrt((hp_before[fmask] ** 2).mean()))
        n1 = float(np.sqrt((hp_after[fmask] ** 2).mean()))
        if n0 > 1e-5:
            noise_gain = n1 / n0
    dark_mask = base_m < 0.35
    shadow_lift = float(delta[dark_mask].mean() * 255.0) if dark_mask.any() else 0.0
    chroma_before = rgb - y[..., None]
    chroma_after = out - y_new[..., None]
    cshift = np.abs(chroma_after - chroma_before).max(axis=2) * 255.0
    abs_l = np.abs(delta) * 255.0
    skin_mask = skin > 0.5
    flat_mask = flat > 0.8
    metrics = {
        'width': int(w), 'height': int(h),
        'detail_gain': round(float(detail_gain), 4),
        'shadow_lift': round(float(shadow_lift), 4),
        'luma_delta_p99': round(float(np.percentile(abs_l, 99)), 4),
        'luma_delta_max': round(float(abs_l.max()), 4),
        'chroma_shift_p99': round(float(np.percentile(cshift, 99)), 4),
        'chroma_shift_max': round(float(cshift.max()), 4),
        'skin_shift_mean': round(float(abs_l[skin_mask].mean()) if skin_mask.any() else 0.0, 4),
        'flat_change_p99': round(float(np.percentile(abs_l[flat_mask], 99)) if flat_mask.any() else 0.0, 4),
        'noise_gain': round(float(noise_gain), 4),
        'halo_max': round(float(max(np.max(y_new - hi), np.max(lo - y_new), 0.0) * 255.0), 4),
        'changed_pct': round(float(changed.mean() * 100.0), 3),
        'flat_ratio': round(flat_ratio, 4),
        'noise_sigma': round(noise * 255.0, 4),
    }
    return out, metrics


def _assess(metrics, strength):
    if metrics['changed_pct'] < 0.2:
        return 'no visible change'
    if metrics['luma_delta_p99'] > LIMITS['luma_p99'] or metrics['luma_delta_max'] > LIMITS['luma_max']:
        return 'luma guard exceeded'
    if metrics['chroma_shift_p99'] > LIMITS['chroma_p99'] or metrics['chroma_shift_max'] > LIMITS['chroma_max']:
        return 'chroma guard exceeded'
    if metrics['flat_change_p99'] > LIMITS['flat_p99']:
        return 'flat guard exceeded'
    if metrics['skin_shift_mean'] > LIMITS['skin_mean']:
        return 'skin guard exceeded'
    if metrics['noise_gain'] > LIMITS['noise_gain']:
        return 'noise guard exceeded'
    if metrics['halo_max'] > LIMITS['halo_max']:
        return 'halo guard exceeded'
    if metrics['detail_gain'] < 0.002 and metrics['shadow_lift'] < 0.005:
        return 'no technical gain'
    return None


def finish(path, style='standard', strength=0.45):
    started = time.perf_counter()
    source = os.fspath(path)
    out = _out_path(source)
    metrics = {}
    raw_style = 'standard' if style is None else str(style).strip().lower().replace('-', '_')
    style = ALIASES.get(raw_style, raw_style)
    try:
        value = float(strength)
        if not math.isfinite(value) or value <= 0.0:
            return _fallback(source, out, 'invalid strength', style, strength, metrics, started)
        strength = min(1.0, value)
    except (TypeError, ValueError):
        return _fallback(source, out, 'invalid strength', style, strength, metrics, started)
    if style != 'monochrome' and style not in STYLES:
        return _fallback(source, out, 'unsupported style: %s' % raw_style, style, strength, metrics, started)
    try:
        with Image.open(source) as src:
            meta = _metadata(src)
            has_alpha = _has_alpha(src)
            src.load()
            image = src.convert('RGBA' if has_alpha else 'RGB')
        w, h = image.size
        metrics.update({'width': w, 'height': h})
        if w < 8 or h < 8:
            return _fallback(source, out, 'image too small', style, strength, metrics, started)
        if w * h > 48000000:
            return _fallback(source, out, 'image too large', style, strength, metrics, started)
        rgb_u8 = np.asarray(image.convert('RGB'), dtype=np.uint8)
        rgb = rgb_u8.astype(np.float32) / 255.0
        alpha_u8 = np.asarray(image.getchannel('A'), dtype=np.uint8) if has_alpha else None
        alpha = (alpha_u8.astype(np.float32) / 255.0) if has_alpha else np.ones((h, w), dtype=np.float32)
        chroma = rgb.max(axis=2) - rgb.min(axis=2)
        mono_ratio = float((chroma < 0.025).mean())
        metrics['monochrome_ratio'] = round(mono_ratio, 4)
        if style == 'monochrome':
            return _fallback(source, out, 'style monochrome protected', style, strength, metrics, started)
        if mono_ratio >= 0.98:
            return _fallback(source, out, 'monochrome image protected', style, strength, metrics, started)
        rgb_out, extra = _enhance(rgb, alpha, style, strength)
        metrics.update(extra)
        if metrics['flat_ratio'] >= 0.97:
            return _fallback(source, out, 'flat image protected', style, strength, metrics, started)
        problem = _assess(metrics, strength)
        if problem:
            return _fallback(source, out, problem, style, strength, metrics, started)
        out_u8 = np.clip(np.floor(rgb_out * 255.0 + 0.5), 0, 255).astype(np.uint8)
        out_image = Image.fromarray(out_u8, 'RGB')
        if has_alpha:
            out_image.putalpha(Image.fromarray(alpha_u8, 'L'))
        marker = {'version': VERSION, 'accepted': True, 'reason': 'applied',
                  'style': style, 'strength': strength, 'chain': 'cpu-pil-numpy'}
        _save_png(out, out_image, meta, marker)
        metrics['elapsed_ms'] = round((time.perf_counter() - started) * 1000.0, 1)
        return {'path': out, 'accepted': True, 'reason': 'applied', 'metrics': metrics}
    except Exception as exc:
        return _fallback(source, out, 'error fallback', style, strength, metrics, started, detail=exc)
