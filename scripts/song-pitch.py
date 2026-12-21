#!/usr/bin/env python
"""song-pitch.py — 唱歌音域分析（song-pitch.js 调用）

用已有的 pYIN（librosa）提基频，统计有效 F0 分布与分位数，
剔除八度离群（局部中位数的 2^k 倍误判），给出音域中心/低/高。

用法：
    python scripts/song-pitch.py 音频1 [音频2 ...] [--json 结果.json]

输出（单行 JSON）：
    {ok, results:[{ok, path, reliable, frames:{...}, f0:{...}, range:{...}}]}
"""
import argparse
import json
import math
import sys

import numpy as np

# Windows 上 print 默认走 cp936，桥接按 utf-8 收就会变乱码
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

SR = 22050
HOP = 512
MIN_VOICED = 100      # 有效帧少于此认为没唱或全是噪声，不移调
MAX_SECONDS = 120.0   # 整首长音频均匀取样，避免 pYIN 跑太久


def die(msg, code=2):
    print(json.dumps({"ok": False, "error": str(msg)}, ensure_ascii=False))
    sys.exit(code)


def load_wav(path):
    import librosa
    y, _ = librosa.load(path, sr=SR, mono=True)
    return np.asarray(y, dtype=np.float32)


def f0_track(y):
    """pYIN 提基频，返回 f0 数组，未发声帧是 NaN。"""
    import librosa
    f0, _, _ = librosa.pyin(
        y, fmin=float(librosa.note_to_hz("C2")), fmax=1100.0, sr=SR,
        frame_length=2048, hop_length=HOP, fill_na=np.nan, center=True)
    return np.asarray(f0, dtype=np.float64)


def drop_octaves(f0, radius=12, min_run=12):
    """剔除相对局部中位数恰好差整数个八度的孤立帧。

    连续 >= min_run 帧（约 0.28s）的八度变化当作真实换八度唱法，保留。
    返回 (保留掩码, 离群帧数)。
    """
    valid = np.isfinite(f0) & (f0 > 0)
    n = len(f0)
    if not valid.any():
        return np.zeros(n, dtype=bool), 0
    logf = np.zeros(n)
    logf[valid] = np.log2(f0[valid])
    flag = np.zeros(n, dtype=bool)
    for t in np.flatnonzero(valid):
        lo, hi = max(0, t - radius), min(n, t + radius + 1)
        nb = np.concatenate((logf[lo:t][valid[lo:t]], logf[t + 1:hi][valid[t + 1:hi]]))
        if len(nb) < 8:
            continue
        d = logf[t] - float(np.median(nb))
        k = int(round(d))
        if k != 0 and abs(d - k) <= 0.2:
            flag[t] = True
    # 连续够长的八度片段视为真实换八度，撤销标记
    t = 0
    while t < n:
        if not flag[t]:
            t += 1
            continue
        s = t
        while t < n and flag[t]:
            t += 1
        if t - s >= min_run:
            flag[s:t] = False
    return (valid & ~flag), int(flag.sum())


def analyze(path):
    try:
        y = load_wav(path)
    except Exception as e:
        return {"ok": False, "path": path, "error": "读音频失败：" + str(e)[:200]}
    dur = len(y) / SR
    if dur < 0.5:
        return {"ok": False, "path": path, "error": "音频太短（%.1fs）" % dur}
    try:
        if dur > MAX_SECONDS:
            seg = MAX_SECONDS / 3.0
            span = dur - seg
            parts = [y[int(span * i / 2 * SR):int((span * i / 2 + seg) * SR)] for i in range(3)]
            f0 = np.concatenate([f0_track(p) for p in parts])
        else:
            f0 = f0_track(y)
    except Exception as e:
        return {"ok": False, "path": path, "error": "音高检测失败：" + str(e)[:200]}

    keep, outliers = drop_octaves(f0)
    voiced = int((np.isfinite(f0) & (f0 > 0)).sum())
    used = f0[keep]
    frames = {
        "total": int(len(f0)), "voiced": voiced, "used": int(len(used)),
        "outliers": outliers, "outlierRatio": round(outliers / max(1, voiced), 4),
    }
    if len(used) < MIN_VOICED:
        return {
            "ok": True, "path": path, "reliable": False, "frames": frames,
            "f0": None, "range": None,
            "error": "有效发声帧不足（%d < %d）" % (len(used), MIN_VOICED),
        }

    q = {}
    for name, pct in (("p10", 10), ("p25", 25), ("p50", 50), ("p75", 75), ("p90", 90)):
        q[name] = float(np.percentile(used, pct))
    f0_out = {k: round(v, 2) for k, v in q.items()}
    f0_out["min"] = round(float(used.min()), 2)
    f0_out["max"] = round(float(used.max()), 2)
    f0_out["mean"] = round(float(used.mean()), 2)
    lo, hi = q["p10"], q["p90"]
    return {
        "ok": True, "path": path, "reliable": True, "frames": frames,
        "f0": f0_out,
        "range": {
            "center": round(q["p50"], 2), "low": round(lo, 2), "high": round(hi, 2),
            "spanSemi": round(12.0 * math.log2(hi / lo), 2),
        },
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", nargs="+", help="一个或多个 wav（支持 flac/mp3，librosa 读）")
    ap.add_argument("--json", default="", help="把结果写到这个文件（不给就打印）")
    args = ap.parse_args()
    try:
        import librosa  # noqa: F401
    except Exception as e:
        die("没装 librosa：" + str(e))

    results = [analyze(p) for p in args.audio]
    out = {"ok": True, "results": results}
    text = json.dumps(out, ensure_ascii=False)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            f.write(text)
    print(text)


if __name__ == "__main__":
    main()
