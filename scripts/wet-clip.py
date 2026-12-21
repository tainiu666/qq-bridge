# 从真·音声素材里剪出「口交时的水声 / 吮吸声 / 口水音」，单独存成样本库。
#
# 为什么要单独做一套，而不是复用 breaths：
#   呼吸是「气流持续几百毫秒、低频为主、包络缓」；
#   吮吸/水声是「几十毫秒的爆发、2kHz 以上能量占比高、起音陡、谱平坦（噪声性）」。
#   两者在频谱上几乎相反，用同一个阈值去抓，抓到的全是彼此的假阳性。
#
# 判据（四条同时满足）：
#   ① 短：0.06 ~ 0.60 秒（水流事件天然比呼吸短一个量级）
#   ② 高频占比高：4kHz 以上能量 / 总能量 高于全片段 75 分位
#   ③ 起音陡：段内峰值 / 段首 30ms 均值 ≥ 2.2（气流是渐入，水声是「啵」）
#   ④ 非周期：浊音帧占比 < 45%（吮吸基本没有稳定基频，有的话更像「唔」）
#
# 用法：
#   python wet-clip.py <音频或目录> [--out 目录] [--min 0.06] [--max 0.6] [--limit 40]
# 输出：<out>/wet-000.wav ...（32kHz 单声道）＋ 最后一行 JSON 汇总
import argparse
import json
import os
import subprocess
import sys
import wave

import numpy as np

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass

FFMPEG = os.environ.get('FFMPEG_PATH', 'E:/ffmpeg/ffmpeg.exe')
SR = 32000


def load_any(path):
    cmd = [FFMPEG, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-']
    raw = subprocess.run(cmd, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, check=False).stdout
    if not raw:
        return None
    return np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0


def normalize(x):
    peak = float(np.abs(x).max()) if len(x) else 0.0
    if peak < 1e-6:
        return x, 1.0
    return x / peak, peak


def analyze(x, win=0.020, hop=0.005):
    """逐帧：rms / 谱平坦度 / 高频占比（4k 以上）/ 过零率。hop 5ms 是为了抓住 60ms 的短事件。"""
    fl = max(1, int(SR * win))
    hp = max(1, int(SR * hop))
    count = 1 + max(0, (len(x) - fl)) // hp
    if count <= 0:
        return None
    idx = np.arange(fl)[None, :] + hp * np.arange(count)[:, None]
    fr = x[idx]
    fr = fr - fr.mean(axis=1, keepdims=True)
    rms = np.sqrt((fr ** 2).mean(axis=1) + 1e-12)
    spec = np.abs(np.fft.rfft(fr * np.hanning(fl)[None, :], axis=1)) + 1e-12
    freqs = np.fft.rfftfreq(fl, 1.0 / SR)
    hi_mask = freqs >= 4000.0
    hf_ratio = spec[:, hi_mask].sum(axis=1) / spec.sum(axis=1)
    flat = np.exp(np.log(spec).mean(axis=1)) / spec.mean(axis=1)
    zcr = (np.abs(np.diff(np.sign(fr), axis=1)) > 0).mean(axis=1)
    return {'rms': rms, 'flat': flat, 'hf': hf_ratio, 'zcr': zcr, 'hop': hp / SR, 'count': count}


def voiced_ratio(seg):
    """段内浊音帧占比：自相关峰强 → 有稳定基频（元音/说话），水声基本不是。"""
    fl = int(SR * 0.03)
    hop = int(SR * 0.015)
    if len(seg) < fl:
        return 0.0
    hits = 0
    total = 0
    lo = int(SR / 500)
    hi = min(fl - 1, int(SR / 70))
    for i in range(0, len(seg) - fl, hop):
        s = seg[i:i + fl]
        s = s - s.mean()
        if np.sqrt((s ** 2).mean()) < 0.01:
            continue
        total += 1
        corr = np.correlate(s, s, mode='full')[fl - 1:]
        band = corr[lo:hi]
        if not len(band):
            continue
        k = int(np.argmax(band)) + lo
        if band[k - lo] > 0.4 * corr[0]:
            hits += 1
    return hits / total if total else 0.0


def save_wav(path, x, fade=0.008):
    seg = np.clip(x, -1.0, 1.0).copy()
    f = int(SR * fade)
    if len(seg) > 2 * f:
        seg[:f] *= np.linspace(0, 1, f)
        seg[-f:] *= np.linspace(1, 0, f)
    pcm = (seg * 32767.0).astype('<i2').tobytes()
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)


def harvest(path, min_sec, max_sec, onset_min=2.2, voiced_max=0.45, hf_pct=75, flat_pct=45, rms_pct=55, funnel=None):
    raw = load_any(path)
    if raw is None or len(raw) < SR:
        return []
    x, peak = normalize(raw)
    a = analyze(x)
    if a is None:
        return []
    rms, flat, hf, step = a['rms'], a['flat'], a['hf'], a['hop']
    nf = a['count']
    # 阈值全按本片段分位走：ASMR 电平差异极大，绝对阈值没有意义
    rms_floor = float(np.percentile(rms, rms_pct))
    hf_lo = float(np.percentile(hf, hf_pct))
    flat_lo = float(np.percentile(flat, flat_pct))
    mask = (rms > rms_floor) & (hf > hf_lo) & (flat > flat_lo)
    if funnel is not None:
        funnel['mask_frames'] = int(mask.sum())
        funnel['frames'] = nf
    out = []
    i = 0
    while i < nf:
        if not mask[i]:
            i += 1
            continue
        j = i
        while j + 1 < nf and mask[j + 1]:
            j += 1
        dur = (j - i + 1) * step
        if funnel is not None:
            funnel['runs'] = funnel.get('runs', 0) + 1
            if min_sec <= dur <= max_sec:
                funnel['dur_ok'] = funnel.get('dur_ok', 0) + 1
        if min_sec <= dur <= max_sec:
            s = int(i * step * SR)
            e = int((j + 1) * step * SR)
            seg = x[s:e]
            if len(seg) > SR * 0.04:
                peak_rms = float(np.sqrt((seg ** 2).mean()) + 1e-9)
                # 起音陡度必须对**段前**的安静部分比，不能对段首 30ms 比：
                # 事件一起音，段首就已经很响了，拿自己比自己永远约等于 1，
                # 结果就是 onset 判据形同虚设（实测 302 段里只剩 68 段过线，全是噪声）。
                pre = rms[max(0, i - 12):i]   # 前 60ms
                pre_rms = float(pre.mean()) if len(pre) else 0.0
                onset = peak_rms / (pre_rms + 1e-9)
                vr = voiced_ratio(seg)
                if funnel is not None:
                    if onset >= onset_min:
                        funnel['onset_ok'] = funnel.get('onset_ok', 0) + 1
                    if vr <= voiced_max:
                        funnel['voiced_ok'] = funnel.get('voiced_ok', 0) + 1
                if onset < onset_min or vr > voiced_max:
                    i = j + 1
                    continue
                wet = float(hf[i:j + 1].mean()) * 0.55 + min(1.0, onset / 6.0) * 0.3 + float(flat[i:j + 1].mean()) * 0.15
                out.append({
                    'start': round(i * step, 2),
                    'dur': round(dur, 3),
                    'hf': round(float(hf[i:j + 1].mean()), 3),
                    'flat': round(float(flat[i:j + 1].mean()), 3),
                    'onset': round(onset, 2),
                    'voiced': round(vr, 2),
                    'wet': round(wet, 3),
                    'rms': round(peak_rms * peak, 4),
                    'x': seg * peak,
                })
        i = j + 1
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src', nargs='+')
    ap.add_argument('--out', default='E:/qq-bridge/state/asmr/wet')
    ap.add_argument('--min', type=float, default=0.06)
    ap.add_argument('--max', type=float, default=0.6)
    ap.add_argument('--limit', type=int, default=40)
    ap.add_argument('--onset', type=float, default=2.2, help='起音陡度下限（段均/段首30ms）')
    ap.add_argument('--voiced-max', type=float, default=0.45, help='浊音帧占比上限')
    ap.add_argument('--hf-pct', type=float, default=75, help='高频占比分位阈值')
    ap.add_argument('--flat-pct', type=float, default=45, help='谱平坦度分位阈值')
    ap.add_argument('--rms-pct', type=float, default=55, help='能量分位阈值')
    ap.add_argument('--funnel', action='store_true', help='打印各过滤阶段的数量，便于调阈值')
    args = ap.parse_args()

    files = []
    for s in args.src:
        if os.path.isdir(s):
            for name in sorted(os.listdir(s)):
                if os.path.splitext(name)[1].lower() in ('.wav', '.mp3', '.flac', '.m4a', '.ogg', '.opus'):
                    files.append(os.path.join(s, name))
        else:
            files.append(s)

    os.makedirs(args.out, exist_ok=True)
    kept = []
    for f in files:
        fn = {} if args.funnel else None
        found = harvest(f, args.min, args.max, onset_min=args.onset, voiced_max=args.voiced_max,
                        hf_pct=args.hf_pct, flat_pct=args.flat_pct, rms_pct=args.rms_pct, funnel=fn)
        if fn is not None:
            print('漏斗 %s: %s' % (os.path.basename(f), json.dumps(fn, ensure_ascii=False)))
        found.sort(key=lambda k: -k['wet'])
        for b in found:
            if len(kept) >= args.limit:
                break
            name = 'wet-%03d.wav' % len(kept)
            save_wav(os.path.join(args.out, name), b.pop('x'))
            b['file'] = name
            b['src'] = os.path.basename(f)
            kept.append(b)
        if len(kept) >= args.limit:
            break

    kept.sort(key=lambda k: -k['wet'])
    print(json.dumps({'ok': True, 'count': len(kept), 'out': args.out, 'top': kept[:10]}, ensure_ascii=False))


if __name__ == '__main__':
    main()
