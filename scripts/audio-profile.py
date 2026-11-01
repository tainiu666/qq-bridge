# 音频画像：把一段 ASMR / 语音片段拆成「能拿去调 TTS 参数」的客观指标。
#
# 为什么要这个：GPT-SoVITS 没有情感向量，"学语气"只能靠三层：
#   ① 节奏——语速、停顿长度、句子长短（speed_factor / text_split_method）
#   ② 质感——气声比例（过零率、谱平坦度）、响度起伏（temperature 的依据）
#   ③ 用词——语气词、句尾（写进提示词，让模型自己说出来）
# 本脚本给的是 ①②，转写给的是 ③。
#
# 用法：python audio-profile.py <wav> [<wav> ...]  → 每行一个 JSON
import json
import sys
import wave

import numpy as np

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass


def read_wav(path):
    with wave.open(path, 'rb') as w:
        n = w.getnframes()
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        raw = w.readframes(n)
    if sw == 2:
        x = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0
    elif sw == 4:
        x = np.frombuffer(raw, dtype='<i4').astype(np.float32) / 2147483648.0
    elif sw == 1:
        x = (np.frombuffer(raw, dtype='<u1').astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError('unsupported sampwidth ' + str(sw))
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x, sr


def frame_stats(x, sr, win=0.025, hop=0.010):
    fl = max(1, int(sr * win))
    hp = max(1, int(sr * hop))
    if len(x) < fl:
        x = np.pad(x, (0, fl - len(x)))
    count = 1 + (len(x) - fl) // hp
    idx = np.arange(fl)[None, :] + hp * np.arange(count)[:, None]
    frames = x[idx]
    frames = frames - frames.mean(axis=1, keepdims=True)
    win_hann = np.hanning(fl)[None, :]
    rms = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)
    zcr = (np.abs(np.diff(np.sign(frames), axis=1)) > 0).mean(axis=1)
    spec = np.abs(np.fft.rfft(frames * win_hann, axis=1)) + 1e-12
    freqs = np.fft.rfftfreq(fl, 1.0 / sr)
    cent = (spec * freqs[None, :]).sum(axis=1) / spec.sum(axis=1)
    # 谱平坦度：白噪声/气声接近 1，浊音（周期性）接近 0
    flat = np.exp(np.log(spec).mean(axis=1)) / spec.mean(axis=1)
    return rms, zcr, cent, flat, hp / sr


def f0_track(x, sr, win=0.04, hop=0.02, fmin=70, fmax=500):
    fl = int(sr * win)
    hp = int(sr * hop)
    if len(x) < fl:
        return np.array([])
    count = 1 + (len(x) - fl) // hp
    out = []
    lo = int(sr / fmax)
    hi = min(fl - 1, int(sr / fmin))
    for i in range(count):
        seg = x[i * hp:i * hp + fl]
        seg = seg - seg.mean()
        if np.sqrt((seg ** 2).mean()) < 0.01:
            out.append(0.0)
            continue
        corr = np.correlate(seg, seg, mode='full')[fl - 1:]
        if hi <= lo + 1:
            out.append(0.0)
            continue
        band = corr[lo:hi]
        k = int(np.argmax(band)) + lo
        out.append(float(sr) / k if band[k - lo] > 0.3 * corr[0] else 0.0)
    return np.array(out)


def analyze(path):
    x, sr = read_wav(path)
    dur = len(x) / float(sr)
    rms, zcr, cent, flat, fstep = frame_stats(x, sr)
    thr = max(float(np.percentile(rms, 20)) * 1.8, float(rms.max()) * 0.045, 1e-4)
    voiced = rms > thr
    f0 = f0_track(x, sr)
    f0v = f0[f0 > 0]
    # 静音段 = 连续 0.18 秒以上的无声
    silent_frames = int(0.18 / fstep)
    spans = []
    run = 0
    for i, v in enumerate(voiced):
        if not v:
            run += 1
        else:
            if run >= silent_frames:
                spans.append(run * fstep)
            run = 0
    if run >= silent_frames:
        spans.append(run * fstep)
    # 气声段：能量够 + 过零率高 + 谱平坦度高（耳语/舔耳/吹气就长这样）
    breath = voiced & (zcr > np.percentile(zcr[voiced], 60)) & (flat > np.percentile(flat[voiced], 55))
    # 长音/尾音：能量持续 + F0 低（啊～那种）
    longy = voiced & (flat < np.percentile(flat[voiced], 45))
    rms_norm = (rms - rms.min()) / (float(rms.max() - rms.min()) + 1e-9)
    return {
        'ok': True,
        'file': path.replace('\\', '/'),
        'seconds': round(dur, 2),
        'sr': sr,
        'speechRatio': round(float(voiced.mean()), 3),
        'silenceCount': len(spans),
        'silenceAvg': round(float(np.mean(spans)), 2) if spans else 0.0,
        'silenceMax': round(float(np.max(spans)), 2) if spans else 0.0,
        'breathRatio': round(float(breath.sum()) / max(1, int(voiced.sum())), 3),
        'voicedRatioInSpeech': round(float(longy.sum()) / max(1, int(voiced.sum())), 3),
        'zcrMean': round(float(zcr[voiced].mean()) if voiced.any() else 0.0, 4),
        'centroidHz': round(float(cent[voiced].mean()) if voiced.any() else 0.0, 1),
        'flatnessMean': round(float(flat[voiced].mean()) if voiced.any() else 0.0, 4),
        'rmsMean': round(float(rms[voiced].mean()) if voiced.any() else 0.0, 4),
        'loudnessSwing': round(float(np.std(rms_norm)), 4),
        'f0Mean': round(float(f0v.mean()) if f0v.size else 0.0, 1),
        'f0Std': round(float(f0v.std()) if f0v.size else 0.0, 1),
        'f0Range': [round(float(np.percentile(f0v, 5)), 1), round(float(np.percentile(f0v, 95)), 1)] if f0v.size else [0, 0],
    }


for p in sys.argv[1:]:
    try:
        print(json.dumps(analyze(p), ensure_ascii=False), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({'ok': False, 'file': p, 'error': type(e).__name__ + ': ' + str(e)[:200]}, ensure_ascii=False), flush=True)
