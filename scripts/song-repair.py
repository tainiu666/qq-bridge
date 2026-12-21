#!/usr/bin/env python
"""song-repair.py — 局部修唱：定位局部音高偏差/八度、破音、掉声，切带上下文干声，精确拼接。

由 src/song-repair.js 调用，三个子命令：
  analyze  在 generated 相对原唱干声定位局部缺陷，返回限定数量/范围的修复窗口（JSON）
  cut      从原唱干声切一段（带上下文）交给同音色转换
  splice   把转换回来的片段按包络对齐、交叉淡化拼回 generated，严格保持采样数
只依赖 numpy + 标准库；有 librosa 时基频用 pYIN（与 scripts/sing-review.py 同口径）。
"""
import argparse
import json
import sys
import wave

import numpy as np

try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass

ANALYSIS_SR = 22050
FRAME = 2048
HOP = 512
FMIN = 65.41      # C2
FMAX = 1100.0
KINDS = ('octave', 'pitch', 'drop', 'break')
WEIGHTS = {'octave': 3.0, 'pitch': 2.0, 'drop': 2.5, 'break': 2.0}
MIN_SEC = {'octave': 0.08, 'pitch': 0.08, 'drop': 0.12, 'break': 0.03}


def out_json(obj):
    print(json.dumps(obj, ensure_ascii=False))


def fail(msg):
    out_json({'ok': False, 'error': str(msg)})
    sys.exit(1)


def read_wav(path):
    """返回 (float32[T, C], sr)。优先 soundfile/librosa，退回标准库 wave。"""
    try:
        import soundfile as sf
        y, sr = sf.read(path, always_2d=True, dtype='float32')
        return np.asarray(y, dtype=np.float32), int(sr)
    except Exception:
        pass
    try:
        import librosa
        y, sr = librosa.load(path, sr=None, mono=False)
        y = np.asarray(y, dtype=np.float32)
        if y.ndim == 1:
            y = y[:, None]
        else:
            y = y.T
        return y, int(sr)
    except Exception:
        pass
    with wave.open(path, 'rb') as w:
        ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if sw == 2:
        a = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0
    elif sw == 1:
        a = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sw == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v & 0x800000, v - 0x1000000, v)
        a = v.astype(np.float32) / 8388608.0
    elif sw == 4:
        a = np.frombuffer(raw, dtype='<i4').astype(np.float32) / 2147483648.0
    else:
        fail('不支持的采样位宽：%d' % sw)
    return a.reshape(-1, ch), sr


def write_wav(path, y, sr):
    y = np.asarray(y, dtype=np.float32)
    if y.ndim == 1:
        y = y[:, None]
    pcm = np.clip(np.round(y * 32767.0), -32768, 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(y.shape[1])
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(pcm.tobytes())


def mono(y):
    y = np.asarray(y, dtype=np.float32)
    return y.mean(axis=1) if y.ndim == 2 else y


def resample_to(y, sr_in, sr_out):
    if sr_in == sr_out:
        return y
    try:
        import librosa
        if y.ndim == 1:
            return librosa.resample(y, orig_sr=sr_in, target_sr=sr_out)
        return np.stack([librosa.resample(y[:, c], orig_sr=sr_in, target_sr=sr_out) for c in range(y.shape[1])], axis=1)
    except Exception:
        pass
    n_out = max(1, int(round(len(y) * sr_out / sr_in)))
    old = np.arange(len(y), dtype=np.float64)
    new = np.linspace(0.0, max(0.0, len(y) - 1.0), n_out)
    if y.ndim == 1:
        return np.interp(new, old, y).astype(np.float32)
    return np.stack([np.interp(new, old, y[:, c]) for c in range(y.shape[1])], axis=1).astype(np.float32)


def _frame_starts(n):
    return HOP * np.arange(n)


def frame_rms(y, frame=FRAME, hop=HOP):
    yp = np.pad(np.asarray(y, dtype=np.float64), (frame // 2, frame // 2))
    cs = np.concatenate([[0.0], np.cumsum(yp * yp)])
    n = 1 + (len(yp) - frame) // hop
    st = hop * np.arange(n)
    ms = (cs[st + frame] - cs[st]) / frame
    return np.sqrt(np.maximum(ms, 0.0) + 1e-12)


def frame_max(y, frame=FRAME, hop=HOP):
    from numpy.lib.stride_tricks import sliding_window_view
    yp = np.pad(np.abs(np.asarray(y, dtype=np.float32)), (frame // 2, frame // 2))
    n = 1 + (len(yp) - frame) // hop
    v = sliding_window_view(yp, frame)[::hop]
    out = np.empty(n, dtype=np.float32)
    for s in range(0, n, 2048):
        out[s:s + 2048] = v[s:s + 2048].max(axis=1)
    return out


def _f0_autocorr(y, sr):
    """numpy 自相关基频（librosa 不可用时的回退），帧网格与 pyin(center=True) 一致。"""
    yp = np.pad(y.astype(np.float32), (FRAME // 2, FRAME // 2))
    n = 1 + (len(yp) - FRAME) // HOP
    f0 = np.full(n, np.nan, dtype=np.float64)
    vo = np.zeros(n, dtype=bool)
    win = np.hanning(FRAME).astype(np.float32)
    lo = max(1, int(sr / FMAX))
    hi = min(FRAME - 2, int(sr / FMIN))
    nfft = 1 << (2 * FRAME - 1).bit_length()
    for s in range(0, n, 512):
        e = min(n, s + 512)
        idx = np.arange(FRAME)[None, :] + HOP * np.arange(s, e)[:, None]
        fr = yp[idx]
        fr = fr - fr.mean(axis=1, keepdims=True)
        fr = fr * win
        F = np.fft.rfft(fr, n=nfft, axis=1)
        ac = np.fft.irfft(F * np.conj(F), n=nfft, axis=1)[:, :FRAME]
        ac0 = np.maximum(ac[:, 0], 1e-12)
        acn = ac / ac0[:, None]
        seg = acn[:, lo:hi + 1]
        k = np.argmax(seg, axis=1)
        peak = seg[np.arange(e - s), k]
        kk = k + lo
        a = acn[np.arange(e - s), kk - 1]
        b = acn[np.arange(e - s), kk]
        c = acn[np.arange(e - s), kk + 1]
        den = a - 2.0 * b + c
        delta = np.where(np.abs(den) > 1e-12, 0.5 * (a - c) / den, 0.0)
        f = sr / np.maximum(1e-9, kk + delta)
        ok = (peak > 0.35) & (f >= FMIN) & (f <= FMAX)
        f0[s:e] = np.where(ok, f, np.nan)
        vo[s:e] = ok
    return f0, vo


def _fix_subharmonic(y, sr, f0, voiced, nfft=4096):
    """修正 f0 的低八度误判：f0 处几乎没能量、而 2*f0 有明显能量时把 f0 翻倍。
    pYIN 对纯音/高基频容易报成一半（真八度偏高会被藏住），这里用频谱兜底。"""
    y = np.asarray(y, dtype=np.float32)
    yp = np.pad(y, (FRAME // 2, FRAME // 2))
    win = np.hanning(FRAME).astype(np.float32)
    m = min(len(f0), 1 + (len(yp) - FRAME) // HOP)
    if m < 1:
        return f0
    mag1 = np.zeros(m, dtype=np.float32)
    mag2 = np.zeros(m, dtype=np.float32)
    for s in range(0, m, 512):
        e = min(m, s + 512)
        idx = np.arange(FRAME)[None, :] + HOP * np.arange(s, e)[:, None]
        spec = np.abs(np.fft.rfft(yp[idx] * win, n=nfft, axis=1))
        for j, fi in enumerate(range(s, e)):
            f = f0[fi]
            if not voiced[fi] or not np.isfinite(f) or f <= 0:
                continue
            b1 = int(round(f * nfft / sr))
            b2 = int(round(2.0 * f * nfft / sr))
            if b2 >= spec.shape[1]:
                continue
            mag1[fi] = spec[j, max(0, b1 - 1):b1 + 2].max()
            mag2[fi] = spec[j, max(0, b2 - 1):b2 + 2].max()
    gate = np.zeros(len(f0), dtype=bool)
    gate[:m] = True
    fix = voiced & gate & np.isfinite(f0) & (mag2 > 0) & (mag1 < 0.15 * mag2) & (2.0 * f0 <= FMAX)
    out = f0.copy()
    out[fix] = f0[fix] * 2.0
    return out


def f0_track(y, sr):
    y = np.asarray(y, dtype=np.float32)
    rms = frame_rms(y)
    try:
        import librosa
        f0, vflag, _ = librosa.pyin(np.asarray(y, dtype=np.float64), fmin=FMIN, fmax=FMAX, sr=sr,
                                    frame_length=FRAME, hop_length=HOP, fill_na=np.nan, center=True)
        f0 = np.asarray(f0, dtype=np.float64)
        voiced = np.asarray(vflag, dtype=bool) & np.isfinite(f0)
    except Exception:
        f0, voiced = _f0_autocorr(y, sr)
    n = min(len(f0), len(voiced), len(rms))
    f0, voiced, rms = f0[:n], voiced[:n], rms[:n]
    thr = max(0.004, 0.06 * float(np.percentile(rms, 95)))
    voiced = voiced & (rms > thr)
    if n:
        f0 = _fix_subharmonic(y, sr, f0, voiced)
    return f0, voiced, rms


def flag_runs(flags, sr, min_sec, gap=2):
    f = np.asarray(flags, dtype=bool).copy()
    idx = np.flatnonzero(f)
    if idx.size == 0:
        return []
    for a, b in zip(idx[:-1], idx[1:]):
        if 1 < b - a <= gap + 1:
            f[a:b] = True
    idx = np.flatnonzero(f)
    runs = []
    start = prev = int(idx[0])
    for i in idx[1:]:
        i = int(i)
        if i == prev + 1:
            prev = i
            continue
        runs.append((start, prev))
        start = prev = i
    runs.append((start, prev))
    res = []
    for a, b in runs:
        t0, t1 = a * HOP / sr, (b + 1) * HOP / sr
        if t1 - t0 >= min_sec:
            res.append((t0, t1))
    return res


def cmd_analyze(a):
    ref, sr_r = read_wav(a.ref)
    gen, sr_g = read_wav(a.gen)
    ref = resample_to(mono(ref), sr_r, ANALYSIS_SR)
    gen = resample_to(mono(gen), sr_g, ANALYSIS_SR)
    n = min(len(ref), len(gen))
    if n < ANALYSIS_SR * 0.5:
        fail('音频太短（ref %.2fs / gen %.2fs）' % (len(ref) / ANALYSIS_SR, len(gen) / ANALYSIS_SR))
    ref, gen = ref[:n], gen[:n]
    sr = ANALYSIS_SR
    duration = n / sr
    f0r, vr, rmsr = f0_track(ref, sr)
    f0g, vg, rmsg = f0_track(gen, sr)
    m = min(len(f0r), len(f0g), len(rmsr), len(rmsg))
    f0r, f0g, vr, vg, rmsr, rmsg = f0r[:m], f0g[:m], vr[:m], vg[:m], rmsr[:m], rmsg[:m]

    both = vr & vg & np.isfinite(f0r) & np.isfinite(f0g)
    adj = np.full(m, np.nan, dtype=np.float64)
    adj[both] = 1200.0 * np.log2(f0g[both] / f0r[both]) - 100.0 * float(a.pitch_shift)
    octave = both & (np.abs(np.abs(adj) - 1200.0) <= float(a.octave_tolerance))
    pitch = both & (np.abs(adj) > float(a.pitch_tolerance)) & ~octave
    drop = vr & ((~vg) | (rmsg < 0.25 * rmsr))
    peak = frame_max(gen)
    dmax = frame_max(np.diff(gen, prepend=gen[0]))
    breakf = (peak >= float(a.clip_threshold)) | (dmax >= float(a.click_threshold))
    k = min(m, len(peak), len(dmax))
    flags = {"octave": octave[:k], "pitch": pitch[:k], "drop": drop[:k], "break": breakf[:k]}

    defects = []
    for kind in KINDS:
        for t0, t1 in flag_runs(flags[kind], sr, MIN_SEC[kind]):
            defects.append({"start": round(t0, 3), "end": round(t1, 3), "kind": kind, "weight": WEIGHTS[kind] * (t1 - t0)})
    defects.sort(key=lambda d: d["start"])

    # 合并相邻缺陷，两侧留余量
    merged = []
    for d in defects:
        s0 = max(0.0, d["start"] - float(a.pad))
        e0 = min(duration, d["end"] + float(a.pad))
        if merged and s0 <= merged[-1]["end"] + 0.15:
            g = merged[-1]
            g["end"] = max(g["end"], e0)
            g["kinds"].append(d["kind"])
            g["score"] += d["weight"]
        else:
            merged.append({"start": s0, "end": e0, "kinds": [d["kind"]], "score": d["weight"]})

    # 最短窗口、最长窗口（居中裁）
    windows = []
    for g in merged:
        s0, e0 = g["start"], g["end"]
        if e0 - s0 < float(a.min_window):
            mid = 0.5 * (s0 + e0)
            s0 = max(0.0, mid - float(a.min_window) / 2)
            e0 = min(duration, s0 + float(a.min_window))
            s0 = max(0.0, e0 - float(a.min_window))
        if e0 - s0 > float(a.max_window):
            mid = 0.5 * (s0 + e0)
            s0 = max(0.0, mid - float(a.max_window) / 2)
            e0 = min(duration, s0 + float(a.max_window))
            s0 = max(0.0, e0 - float(a.max_window))
        if e0 - s0 < 0.05:
            continue
        windows.append({"start": round(s0, 3), "end": round(e0, 3),
                        "kinds": sorted(set(g["kinds"]), key=KINDS.index), "score": round(g["score"], 3)})

    # 限定次数与总时长：分高/时间长优先
    chosen, used = [], 0.0
    for w in sorted(windows, key=lambda x: (-x["score"], x["start"])):
        if len(chosen) >= int(a.max_repairs):
            break
        span = w["end"] - w["start"]
        if used + span > float(a.max_total) + 1e-6:
            continue
        chosen.append(w)
        used += span
    chosen.sort(key=lambda x: x["start"])

    out_json({
        "ok": True,
        "sampleRate": sr,
        "duration": round(duration, 4),
        "pitchShift": float(a.pitch_shift),
        "defects": [{"start": d["start"], "end": d["end"], "kind": d["kind"]} for d in defects],
        "windows": chosen,
        "totalSeconds": round(used, 3),
    })


def cmd_cut(a):
    y, sr = read_wav(a.src)
    n = len(y)
    s = int(round(float(a.start) * sr))
    e = int(round(float(a.end) * sr))
    s = max(0, min(n, s))
    e = max(s, min(n, e))
    seg = y[s:e]
    if len(seg) < 1:
        fail('切片为空')
    write_wav(a.out, seg, sr)
    out_json({"ok": True, "out": a.out, "sampleRate": sr, "channels": int(seg.shape[1]),
              "samples": int(len(seg)), "startSample": s, "endSample": e})


def _envelope(y, hop):
    y = np.asarray(y, dtype=np.float64)
    n = len(y) // hop
    if n < 1:
        return np.zeros(0, dtype=np.float64)
    frames = y[:n * hop].reshape(n, hop)
    return np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)


def estimate_lag(cut, patch, sr, max_lag_sec=0.4, hop=128):
    """patch 相对 cut 的延迟采样数（patch[t] ≈ cut[t-lag]）；包络相关太弱返回 0。"""
    ec, ep = _envelope(cut, hop), _envelope(patch, hop)
    n = min(len(ec), len(ep))
    if n < 8:
        return 0
    ec, ep = ec[:n], ep[:n]
    if float(np.std(ec)) < 1e-6 or float(np.std(ep)) < 1e-6:
        return 0
    max_lag = int(max_lag_sec * sr / hop)
    best_lag, best_score = 0, 0.3
    for lag in range(-max_lag, max_lag + 1):
        if lag >= 0:
            if lag >= n - 4:
                break
            aa, bb = ep[lag:], ec[:n - lag]
        else:
            if -lag >= n - 4:
                break
            aa, bb = ep[:n + lag], ec[-lag:]
        aa = aa - aa.mean()
        bb = bb - bb.mean()
        den = float(np.sqrt(float((aa * aa).sum()) * float((bb * bb).sum())))
        if den <= 1e-12:
            continue
        s = float((aa * bb).sum()) / den
        if s > best_score:
            best_score, best_lag = s, lag
    return best_lag * hop


def cmd_splice(a):
    base, sr = read_wav(a.base)
    patch, psr = read_wav(a.patch)
    if psr != sr:
        patch = resample_to(patch, psr, sr)
    base_n, bc = int(base.shape[0]), int(base.shape[1])
    if int(patch.shape[1]) != bc:
        pmono = patch.mean(axis=1, keepdims=True)
        patch = np.repeat(pmono, bc, axis=1) if bc > 1 else pmono
    lag = 0
    if a.cut:
        cut, csr = read_wav(a.cut)
        if csr != sr:
            cut = resample_to(cut, csr, sr)
        lag = estimate_lag(cut.mean(axis=1), patch.mean(axis=1), sr, float(a.max_lag))
    at = int(round(float(a.at) * sr))
    start = at - lag
    xf = max(0, int(round(float(a.xfade) * sr)))
    m = int(patch.shape[0])
    k = np.arange(m, dtype=np.float64)
    if xf > 0:
        w_in = np.sin(0.5 * np.pi * np.minimum(1.0, (k + 0.5) / xf))
        w_out = np.sin(0.5 * np.pi * np.minimum(1.0, (m - 0.5 - k) / xf))
        w = w_in * w_out
    else:
        w = np.ones(m, dtype=np.float64)
    out = base.astype(np.float64).copy()
    pos = start + np.arange(m)
    ok = (pos >= 0) & (pos < base_n)
    pv = pos[ok]
    wv = w[ok][:, None]
    out[pv] = out[pv] * np.sqrt(np.maximum(0.0, 1.0 - wv * wv)) + patch[ok].astype(np.float64) * wv
    out = out.astype(np.float32)
    write_wav(a.out, out, sr)
    out_json({"ok": True, "out": a.out, "sampleRate": sr, "channels": bc,
              "samples": int(out.shape[0]), "baseSamples": base_n, "lagSamples": int(lag),
              "startSample": int(start), "replacedSamples": int(ok.sum())})


def main():
    ap = argparse.ArgumentParser(description='局部修唱辅助脚本')
    sub = ap.add_subparsers(dest='cmd', required=True)

    p = sub.add_parser('analyze')
    p.add_argument('--ref', required=True)
    p.add_argument('--gen', required=True)
    p.add_argument('--pitch-shift', type=float, default=0.0)
    p.add_argument('--max-repairs', type=int, default=3)
    p.add_argument('--max-window', type=float, default=6.0)
    p.add_argument('--max-total', type=float, default=15.0)
    p.add_argument('--pitch-tolerance', type=float, default=120.0)
    p.add_argument('--octave-tolerance', type=float, default=150.0)
    p.add_argument('--clip-threshold', type=float, default=0.99)
    p.add_argument('--click-threshold', type=float, default=0.3)
    p.add_argument('--min-window', type=float, default=0.35)
    p.add_argument('--pad', type=float, default=0.12)
    p.set_defaults(fn=cmd_analyze)

    p = sub.add_parser('cut')
    p.add_argument('--src', required=True)
    p.add_argument('--start', required=True)
    p.add_argument('--end', required=True)
    p.add_argument('--out', required=True)
    p.set_defaults(fn=cmd_cut)

    p = sub.add_parser('splice')
    p.add_argument('--base', required=True)
    p.add_argument('--patch', required=True)
    p.add_argument('--cut', default='')
    p.add_argument('--at', required=True)
    p.add_argument('--xfade', type=float, default=0.08)
    p.add_argument('--max-lag', type=float, default=0.4)
    p.add_argument('--out', required=True)
    p.set_defaults(fn=cmd_splice)

    a = ap.parse_args()
    try:
        a.fn(a)
    except SystemExit:
        raise
    except Exception as e:
        fail(type(e).__name__ + ': ' + str(e))


if __name__ == '__main__':
    main()