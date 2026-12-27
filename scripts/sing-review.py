#!/usr/bin/env python
"""sing-review.py — 唱歌自审脚本（singing.js 调用）

把「她的清唱」和「原唱人声干轨」放在同一条时间轴上比，输出客观分数。

为什么要它：seed-vc 唱转完直接发出去，跑偏了也没人知道——提示词里要求
「先自己听一下」，但模型听不见音频。这个脚本把「听」换成可量化的指标：
音高命中率、有声区重合度、包络/起音相关性、静音比例、削波。分数太低
由上层决定局部修复或同音色重唱，未经明确允许不切换原唱。

用法：
    python scripts/sing-review.py --ref 原唱干轨.wav --gen 她唱的.wav \
        --json 结果.json [--min-score 72] [--segments 3]

输出 JSON：
    {ok, score, verdict, pass, metrics:{...}, notes:[...], elapsed}
"""
import argparse
import json
import sys
import time

import numpy as np

# Windows 上 print 默认走 cp936，桥接按 utf-8 收就会变乱码
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


def die(msg, code=2):
    print(json.dumps({"ok": False, "error": str(msg)}, ensure_ascii=False))
    sys.exit(code)


def load_wav(path, sr=22050):
    import librosa
    y, _ = librosa.load(path, sr=sr, mono=True)
    return np.asarray(y, dtype=np.float32)


def rms_frames(y, frame=1024, hop=256, chunk=512):
    if len(y) < frame:
        return np.zeros(1, dtype=np.float32)
    n = 1 + (len(y) - frame) // hop
    # 每块只物化 chunk×frame 的索引/帧矩阵，逐行结果与整段广播完全一致。
    parts = []
    for start in range(0, n, chunk):
        stop = min(n, start + chunk)
        idx = np.arange(frame)[None, :] + hop * np.arange(start, stop)[:, None]
        parts.append(np.sqrt(np.mean(y[idx] ** 2, axis=1) + 1e-12))
    return np.concatenate(parts)


def pearson(a, b):
    n = min(len(a), len(b))
    if n < 8:
        return 0.0
    a = a[:n].astype(np.float64)
    b = b[:n].astype(np.float64)
    a = a - a.mean()
    b = b - b.mean()
    den = np.sqrt((a * a).sum() * (b * b).sum())
    if den <= 1e-12:
        return 0.0
    return float((a * b).sum() / den)


def f0_track(y, sr):
    """pYIN 提基频。返回 (f0, 时间点)，未发声帧是 NaN。"""
    import librosa
    f0, voiced_flag, _ = librosa.pyin(
        y, fmin=float(librosa.note_to_hz("C2")), fmax=1100.0, sr=sr,
        frame_length=2048, hop_length=512, fill_na=np.nan, center=True)
    return np.asarray(f0, dtype=np.float64), np.asarray(voiced_flag, dtype=bool)


def chroma_profile(y, sr):
    """整段的 12 音级能量分布（能量加权平均），用来比"是不是一个调"。"""
    import librosa
    c = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=512)
    w = np.linalg.norm(c, axis=0)
    if not np.isfinite(w).all() or w.sum() <= 1e-9:
        return None
    return (c * w).sum(axis=1) / w.sum()


def key_alignment(vocal_y, inst_y, sr):
    """她和伴奏的调性对齐情况。

    返回 (零旋转相似度, 最佳旋转相似度, 最佳旋转半音数)。
    "最佳旋转不为 0 且明显更好" = 两者不在一个调上（升/降了几个半音），
    混音之后人耳听到的就是跑调 —— 这是 singing.js 移调伴奏要防的那个 bug。
    """
    a = chroma_profile(vocal_y, sr)
    b = chroma_profile(inst_y, sr)
    if a is None or b is None:
        return None
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if na <= 1e-9 or nb <= 1e-9:
        return None
    a, b = a / na, b / nb
    base = float(np.dot(a, b))
    best_s, best_k = base, 0
    for k in range(1, 12):
        s = float(np.dot(a, np.roll(b, k)))
        if s > best_s:
            best_s, best_k = s, k
    return base, best_s, best_k


def review_windows(ref, sr, length, count):
    """按原唱干声的有效时长分层，不根据生成效果挑选片段。"""
    total = len(ref)
    if length >= total or length < 5 * sr:
        return [0]
    step = max(1, sr // 10)
    rms = rms_frames(ref, frame=step, hop=step)
    threshold = max(1e-3, float(np.percentile(rms, 95)) * 0.10)
    active = np.flatnonzero(rms >= threshold)
    # 短歌尽量覆盖全曲；静音素材保持均匀取样，让原有发声帧检查拦截。
    count = max(1, min(int(count), int(np.ceil(total / length))))
    if not len(active) or total <= count * length:
        if count == 1:
            return [(total - length) // 2]
        return np.linspace(0, total - length, count, dtype=int).tolist()
    # 人声稀疏时减少重复或落在空白处的窗口。
    count = min(count, max(1, (len(active) * step + length - 1) // length))
    starts = []
    for i in range(count):
        mid = int(active[(2*i + 1) * len(active) // (2*count)]) * step + step // 2
        lo = starts[-1] + length if starts else 0
        hi = total - (count - i) * length
        starts.append(max(lo, min(hi, mid - length // 2)))
    return starts


def analyze_segment(ref, gen, sr):
    """分析一段对齐的音频，返回指标字典。"""
    import librosa

    n = min(len(ref), len(gen))
    if n < sr:
        return None
    ref = ref[:n]
    gen = gen[:n]

    f0r, vr = f0_track(ref, sr)
    f0g, vg = f0_track(gen, sr)
    m = min(len(f0r), len(f0g))
    f0r, f0g, vr, vg = f0r[:m], f0g[:m], vr[:m], vg[:m]

    both = vr & vg & np.isfinite(f0r) & np.isfinite(f0g)
    either = vr | vg
    any_ref = vr & np.isfinite(f0r)

    pitch_hit = 0.0
    cents_med = 0.0
    contour_corr = 0.0
    global_shift = 0.0
    if both.sum() >= 50:
        cents = 1200.0 * np.log2(f0g[both] / f0r[both])
        # 先扣掉整体移调：换音色时音域不匹配（或 --semi-tone-shift 非 0）会让整首统一偏高/偏低，
        # 人耳只觉得「调不一样」，不该判成跑调。取中位数为整体偏移，扣完剩下的才是个体跑调。
        global_shift = float(np.median(cents))
        adj = cents - global_shift
        pitch_hit = float(np.mean(np.abs(adj) <= 50.0))
        cents_med = float(np.median(np.abs(adj)))
        contour_corr = pearson(np.log2(f0r[both]), np.log2(f0g[both]))

    voicing_iou = float(both.sum() / max(1, either.sum()))
    # 原唱在唱、她没出声 = 漏唱，比「多唱」严重
    covered = float(both.sum() / max(1, any_ref.sum()))

    er = rms_frames(ref)
    eg = rms_frames(gen)
    env_corr = pearson(er, eg)

    osr = librosa.onset.onset_strength(y=ref, sr=sr, hop_length=512)
    osg = librosa.onset.onset_strength(y=gen, sr=sr, hop_length=512)
    onset_corr = pearson(osr, osg)

    # 静音比例差：她比原唱多出一大截静音，说明尾音/长音被吞了
    sil_r = float(np.mean(er < 1e-3))
    sil_g = float(np.mean(eg < 1e-3))
    silence_gap = float(sil_g - sil_r)

    clip = float(np.mean(np.abs(gen) >= 0.999))
    gen_db = float(20 * np.log10(max(1e-9, float(np.sqrt(np.mean(gen ** 2))))))
    ref_db = float(20 * np.log10(max(1e-9, float(np.sqrt(np.mean(ref ** 2))))))

    # 音质类：原来只看音高/包络，合成的金属味、爆音、忽大忽小完全没测
    try:
        import librosa
        flat = float(np.mean(librosa.feature.spectral_flatness(y=gen)))
    except Exception:
        flat = 0.0
    peak = float(np.max(np.abs(gen))) or 1e-9
    diffs = np.abs(np.diff(gen))
    click_ratio = float(np.mean(diffs > 0.25 * peak)) if len(diffs) else 0.0
    # 响度一致性只看「有声帧」：歌词有停顿，直接对全部帧求 dB 标准差会把正常换气
    # 当成「忽大忽小」（实测同一段音频都会被误判）。用 90-10 分位差，抗停顿。
    fl = int(sr * 0.5)
    def _loud_spread(sig):
        if len(sig) < fl * 2:
            return 0.0
        rr = np.sqrt(np.mean(sig[: (len(sig) // fl) * fl].reshape(-1, fl) ** 2, axis=1) + 1e-12)
        loud = rr[rr > float(np.max(rr)) * 0.08]
        if len(loud) < 4:
            return 0.0
        dbs = 20 * np.log10(np.maximum(loud, 1e-9))
        return float(np.percentile(dbs, 90) - np.percentile(dbs, 10))
    # 只比较「她比原唱多出来的起伏」：唱歌本来就有强弱，绝对阈值必然误报。
    rms_db_std = float(_loud_spread(gen) - _loud_spread(ref))

    return {
        "pitchHit": round(pitch_hit, 4),
        "pitchCentsMedian": round(cents_med, 1),
        "pitchContourCorr": round(contour_corr, 4),
        "voicingIou": round(voicing_iou, 4),
        "coverage": round(covered, 4),
        "envCorr": round(env_corr, 4),
        "onsetCorr": round(onset_corr, 4),
        "silenceGap": round(silence_gap, 4),
        "clipRatio": round(clip, 5),
        "genDb": round(gen_db, 1),
        "refDb": round(ref_db, 1),
        "globalShiftCents": round(global_shift, 1),
        "flatness": round(flat, 5),
        "clickRatio": round(click_ratio, 5),
        "rmsDbStd": round(rms_db_std, 2),
        "voicedFrames": int(both.sum()),
        "refVoicedFrames": int(any_ref.sum()),
    }


def main():
    t0 = time.time()
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", required=True, help="原唱人声干轨 wav")
    ap.add_argument("--gen", required=True, help="她唱出来的 wav")
    ap.add_argument("--json", default="", help="把结果写到这个文件（不给就打印）")
    ap.add_argument("--min-score", type=float, default=78.0)
    ap.add_argument("--segments", type=int, default=2, help="均匀取几段分析（整首太长，取样即可）")
    ap.add_argument("--segment-seconds", type=float, default=25.0)
    ap.add_argument("--inst", default="", help="伴奏轨 wav（可选）：给了就额外核对她和伴奏是不是一个调")
    args = ap.parse_args()

    try:
        import librosa  # noqa: F401
    except Exception as e:
        die("没装 librosa：" + str(e))

    sr = 22050
    try:
        ref = load_wav(args.ref, sr)
        gen = load_wav(args.gen, sr)
    except Exception as e:
        die("读音频失败：" + str(e))

    if len(ref) < sr * 0.5 or len(gen) < sr * 0.5:
        die("音频太短，没法审（ref %.1fs / gen %.1fs）" % (len(ref) / sr, len(gen) / sr))

    total = min(len(ref), len(gen))
    dur_ref = len(ref) / sr
    dur_gen = len(gen) / sr
    duration_drift = abs(dur_gen - dur_ref) / max(1e-6, dur_ref)

    seg_len = min(total, max(sr, int(args.segment_seconds * sr)))
    starts = review_windows(ref[:total], sr, seg_len, args.segments)

    parts = []
    for st in starts:
        got = analyze_segment(ref[st:st + seg_len], gen[st:st + seg_len], sr)
        if got:
            parts.append(got)
    if not parts:
        die("分析窗口全都太短")

    keys = parts[0].keys()
    agg = {}
    for k in keys:
        vals = [p[k] for p in parts]
        agg[k] = float(np.mean(vals))

    voiced = int(agg.get("voicedFrames", 0))
    reliable = voiced >= 100

    hit = agg.get("pitchHit", 0.0)
    iou = agg.get("voicingIou", 0.0)
    cov = agg.get("coverage", 0.0)
    env = max(0.0, min(1.0, agg.get("envCorr", 0.0)))
    onset = max(0.0, min(1.0, agg.get("onsetCorr", 0.0)))
    cents = agg.get("pitchCentsMedian", 200.0)
    sil_gap = agg.get("silenceGap", 0.0)
    clip = agg.get("clipRatio", 0.0)

    # 调性对齐：她把音高整个挪了几个半音，审美上未必算错，但伴奏没跟着挪就是跑调。
    inst_cmp = None
    if args.inst:
        try:
            inst_y = load_wav(args.inst, sr)
            n = min(len(gen), len(inst_y))
            if n > sr * 2:
                inst_cmp = key_alignment(gen[:n], inst_y[:n], sr)
        except Exception:
            inst_cmp = None

    # 基础分：音高命中占大头，其次是「有没有跟着原唱一起唱」（有声区重合/覆盖）
    score = 100.0 * (0.52 * hit + 0.18 * cov + 0.12 * iou + 0.11 * env + 0.07 * onset)
    score += 8.0 * max(0.0, 1.0 - min(1.0, cents / 250.0))  # 音高偏差越小加分越多

    notes = []
    if hit < 0.6:
        notes.append("音高跟原唱分家（命中率 %.0f%%），跑调很明显" % (hit * 100))
    elif hit < 0.8:
        notes.append("部分音高偏离原唱（命中率 %.0f%%）" % (hit * 100))
    if cov < 0.75:
        notes.append("原唱唱的地方她有 %.0f%% 没跟着出声，像漏唱/吞字" % ((1 - cov) * 100))
    if sil_gap > 0.2:
        notes.append("静音比原唱多 %.0f%%，尾音多半被吃掉了" % (sil_gap * 100))
        score -= 12
    if clip > 0.001:
        notes.append("有削波失真（%.2f%% 采样顶到 0dB），唱转音量没控住" % (clip * 100))
        score -= 10
    flat = agg.get("flatness", 0.0)
    click = agg.get("clickRatio", 0.0)
    rmsstd = agg.get("rmsDbStd", 0.0)
    gshift = agg.get("globalShiftCents", 0.0)
    if flat > 0.08:
        notes.append("音色发毛发闷、金属味重（谱平坦度 %.3f）" % flat)
        score -= min(8.0, (flat - 0.08) * 120)
    if click > 0.002:
        notes.append("有爆音/咔哒（%.2f%% 采样突变）" % (click * 100))
        score -= min(6.0, click * 800)
    if rmsstd > 8:
        notes.append("比原唱多了 %.1f dB 的忽大忽小" % rmsstd)
        score -= min(4.0, (rmsstd - 8) * 0.6)
    if abs(gshift) >= 100:
        notes.append("整体比原唱%s了约 %.0f 音分（%.1f 个半音）" % ("高" if gshift > 0 else "低", abs(gshift), abs(gshift) / 100.0))
    if inst_cmp:
        base_sim, best_sim, best_k = inst_cmp
        shift = best_k if best_k <= 6 else best_k - 12
        gain = best_sim - base_sim
        if gain > 0.12 and abs(shift) >= 2:
            notes.append("她和伴奏差了约 %d 个半音的调（转 %d 格才对得上，相似度 %.2f→%.2f），混在一起会明显跑调"
                         % (abs(shift), shift, base_sim, best_sim))
            score -= min(30.0, 12.0 + abs(shift) * 3.0)
        elif base_sim < 0.55:
            notes.append("和伴奏的和声吻合度偏低（%.2f），可能不在一个调上" % base_sim)
            score -= 8.0
    if duration_drift > 0.03:
        notes.append("长度和原唱差 %.1f%%（%.1fs vs %.1fs），唱转被截断或多吐了" % (duration_drift * 100, dur_gen, dur_ref))
        score -= 10
    if duration_drift > 0.08:
        # 差这么多已经不是一个完整版本了，哪怕音高对也不该放行
        notes.append("长度偏差超过 8%，判定为不完整，最高只能给 55 分")
        score = min(score, 55.0)
    if not reliable:
        notes.append("有效发声太少（%d 帧），这段基本没唱或全是噪声" % voiced)
        score = min(score, 25.0)

    score = float(max(0.0, min(100.0, score)))
    if not reliable:
        verdict = "失效"
    elif score >= 82:
        verdict = "很好"
    elif score >= args.min_score:
        verdict = "还行"
    elif score >= 60:
        verdict = "勉强"
    else:
        verdict = "差"

    result = {
        "ok": True,
        "score": round(score, 1),
        "verdict": verdict,
        "pass": bool(reliable and score >= args.min_score),
        "reliable": reliable,
        "minScore": args.min_score,
        "metrics": {k: (round(v, 4) if isinstance(v, float) else v) for k, v in agg.items()},
        "duration": {"ref": round(dur_ref, 2), "gen": round(dur_gen, 2), "drift": round(duration_drift, 4)},
        "segments": len(parts),
        "sampleStartsSec": [round(st / sr, 2) for st in starts],
        "globalShiftCents": round(agg.get("globalShiftCents", 0.0), 1),
        "audioQuality": {
            "flatness": round(agg.get("flatness", 0.0), 5),
            "clickRatio": round(agg.get("clickRatio", 0.0), 5),
            "rmsDbStd": round(agg.get("rmsDbStd", 0.0), 2),
        },
        "accompaniment": (None if not inst_cmp else {
            "alignedSim": round(inst_cmp[0], 3),
            "bestSim": round(inst_cmp[1], 3),
            "bestRotate": (inst_cmp[2] if inst_cmp[2] <= 6 else inst_cmp[2] - 12),
            "gain": round(inst_cmp[1] - inst_cmp[0], 3),
        }),
        "notes": notes,
        "elapsed": round(time.time() - t0, 1),
    }
    text = json.dumps(result, ensure_ascii=False, indent=1)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            f.write(text)
        print(json.dumps({k: result[k] for k in ("ok", "score", "verdict", "pass", "elapsed")}, ensure_ascii=False))
    else:
        print(text)


if __name__ == "__main__":
    main()
